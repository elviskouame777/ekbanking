import { prisma } from "./prisma.js";

/**
 * Cache mémoire du singleton TokenSetting.
 *
 * ─────────────────────────────────────────────────────────────────────
 * POURQUOI UN CACHE
 *
 * extractPayload() est appelé à CHAQUE requête authentifiée (et il y en
 * a beaucoup : /kpi, /me, /balances, /messages/unread…). Une lecture
 * DB supplémentaire à chaque appel ajouterait 1-3 ms sur toutes les
 * routes, pour une donnée qui change plusieurs fois par ANNÉE en
 * conditions normales (rotation de secret, kill-switch de crise).
 *
 * Trente secondes de TTL est le compromis : un kill-switch posé à T
 * met au PIRE T+30 s à atteindre toutes les sessions actives (chaque
 * worker a son propre cache). C'est acceptable pour un incident où
 * l'exploitant a déjà pris la décision à chaud ; les 30 s n'ouvrent pas
 * une fenêtre d'attaque, elles la ferment un peu plus tard.
 *
 * ─────────────────────────────────────────────────────────────────────
 * POURQUOI PAS « FORCER LE REFRESH »
 *
 * On pourrait exposer invalidate() depuis les routes qui modifient
 * TokenSetting pour tomber à zéro-TTL — ça marcherait dans ce
 * processus, mais pas dans les AUTRES workers du même déploiement. La
 * seule invalidation réellement globale est… le TTL. Autant n'avoir
 * qu'un chemin, prévisible.
 */

export interface TokenSettings {
  clientInvalidBefore: Date | null;
  adminInvalidBefore: Date | null;
  previousSecretAcceptedUntil: Date | null;
  lastRotationAt: Date | null;
  lastRotationBy: string | null;
}

const TTL_MS = 30_000;

let cache: TokenSettings | null = null;
let cacheExpiresAt = 0;
let lectureEnCours: Promise<TokenSettings> | null = null;

/* Valeurs par défaut quand la table est vide (fraîchement migrée mais
   singleton pas encore inséré — la migration le fait, mais mieux vaut
   un défaut inoffensif que planter l'auth). */
const DEFAUT: TokenSettings = {
  clientInvalidBefore: null,
  adminInvalidBefore: null,
  previousSecretAcceptedUntil: null,
  lastRotationAt: null,
  lastRotationBy: null,
};

async function lireDepuisDb(): Promise<TokenSettings> {
  const row = await prisma.tokenSetting.findUnique({ where: { id: 1 } });
  if (!row) return DEFAUT;
  return {
    clientInvalidBefore: row.clientInvalidBefore,
    adminInvalidBefore: row.adminInvalidBefore,
    previousSecretAcceptedUntil: row.previousSecretAcceptedUntil,
    lastRotationAt: row.lastRotationAt,
    lastRotationBy: row.lastRotationBy,
  };
}

/**
 * Rend les réglages, depuis le cache si frais. Jamais null : si la
 * table est vide ou la DB indisponible au boot froid, on retombe sur
 * DEFAUT (tous les kill-switches à null = auth inchangée).
 *
 * Réentrance : une seule lecture DB à la fois. Des appels concurrents
 * partagent la promesse en cours plutôt que de multiplier les
 * requêtes au moment où le cache expire.
 */
export async function getTokenSettings(): Promise<TokenSettings> {
  const maintenant = Date.now();
  if (cache && maintenant < cacheExpiresAt) return cache;
  if (lectureEnCours) return lectureEnCours;
  lectureEnCours = lireDepuisDb()
    .then((valeur) => {
      cache = valeur;
      cacheExpiresAt = Date.now() + TTL_MS;
      return valeur;
    })
    .catch((err) => {
      /* Lecture DB en échec : on NE met PAS à jour le cache (il garde
         sa dernière valeur fraîche), mais on laisse l'appelant voir
         l'erreur plutôt que d'inventer silencieusement un DEFAUT qui
         laisserait passer des sessions censées être invalidées. */
      throw err;
    })
    .finally(() => {
      lectureEnCours = null;
    });
  return lectureEnCours;
}

/** Utilitaire pour les tests. Ne pas appeler en production. */
export function _reinitCacheTests(): void {
  cache = null;
  cacheExpiresAt = 0;
}
