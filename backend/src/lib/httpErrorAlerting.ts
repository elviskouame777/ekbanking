import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { notifierTelegram } from "./telegram.js";

/**
 * DÉTECTION DES 5xx + ALERTE TELEGRAM ANTI-SPAM.
 *
 * Pourquoi c'est à part :
 *
 *  Un 5xx, c'est le serveur qui s'est cassé — pas la faute de l'appelant.
 *  C'est ce qu'on veut être le PREMIER à savoir. Sans mécanisme, un
 *  export PDF qui plante en prod remplit silencieusement le log fichier
 *  de Render pendant trois jours avant qu'un client appelle le support
 *  pour dire « ça marche plus ».
 *
 * Pourquoi ANTI-SPAM :
 *
 *  Un bug qui lève sur chaque requête (/api/client/me plante → 500 à
 *  chaque /balances, /messages, /kpi) génère des DIZAINES de 5xx par
 *  seconde. Noyer Telegram sous 300 messages en 30 s n'aide personne :
 *  on reçoit UN signalement, puis plus rien pendant 5 min sur ce même
 *  type d'erreur. Le signalement contient le compteur accumulé — on
 *  sait si c'est « 1 occurrence » ou « 2 000 ».
 *
 * Clé anti-spam = URL route (sans paramètres) + statut + nom de l'erreur
 *  Fastify remplace les `:id` par des valeurs concrètes dans
 *  request.url, mais `routeOptions.url` garde le motif — on l'utilise
 *  pour agréger. Pas de nom d'erreur quand c'est un reply.code(500)
 *  nu (un handler qui plante sans Error → statut mais pas d'err).
 */

interface SeauAlerte {
  compteur: number;
  premierEchantillon: string;  // Pour mettre le message d'erreur ou le stack
  fenetreOuverteJusqu: number; // epoch ms
}

const SEAUX = new Map<string, SeauAlerte>();
const FENETRE_ANTI_SPAM_MS = 5 * 60 * 1000;

/* Nettoyage périodique : on retire les seaux dont la fenêtre est
   fermée. Sans ça, une attaque qui bombarde pendant 20 min laisserait
   des milliers de clés en mémoire. 30 s de période suffisent. */
const PURGE_MS = 30_000;
let intervalPurge: ReturnType<typeof setInterval> | null = null;

function demarrerPurgeSiNecessaire(): void {
  if (intervalPurge !== null) return;
  intervalPurge = setInterval(() => {
    const maintenant = Date.now();
    for (const [cle, seau] of SEAUX) {
      if (seau.fenetreOuverteJusqu < maintenant) SEAUX.delete(cle);
    }
  }, PURGE_MS);
  /* unref() pour ne pas tenir le processus Node ouvert pendant les
     tests ni dans un worker qui s'arrête proprement. */
  intervalPurge.unref?.();
}

function construireCle(
  request: FastifyRequest,
  statut: number,
  erreur: Error | undefined
): string {
  const motif = request.routeOptions?.url ?? request.url.split("?")[0];
  const nomErreur = erreur?.name ?? "Error";
  return `${request.method} ${motif} ${statut} ${nomErreur}`;
}

/**
 * Décide s'il faut ENVOYER une alerte pour cet évènement, et sinon
 * incrémente le compteur du seau existant. Rend true si c'est le
 * premier de la fenêtre (ou si la fenêtre a expiré depuis).
 */
function faudraitAlerter(cle: string, premierEchantillon: string): boolean {
  const maintenant = Date.now();
  const existant = SEAUX.get(cle);
  if (existant && existant.fenetreOuverteJusqu >= maintenant) {
    existant.compteur += 1;
    return false;
  }
  SEAUX.set(cle, {
    compteur: 1,
    premierEchantillon,
    fenetreOuverteJusqu: maintenant + FENETRE_ANTI_SPAM_MS,
  });
  return true;
}

export function brancherAlertes5xx(app: FastifyInstance): void {
  demarrerPurgeSiNecessaire();

  /* onError se déclenche quand un handler THROW. Les reply.code(500)
     nus (sans throw) ne passent PAS par ici — c'est onResponse qui les
     attrape plus bas. Les deux hooks sont nécessaires, pas redondants. */
  app.addHook("onError", async (request, _reply, erreur) => {
    const statut = (erreur as { statusCode?: number }).statusCode ?? 500;
    if (statut < 500) return;
    const cle = construireCle(request, statut, erreur);
    const echantillon = erreur.stack ?? erreur.message ?? "sans message";
    if (!faudraitAlerter(cle, echantillon)) return;
    envoyerAlerte(request, statut, erreur, echantillon);
  });

  /* onResponse déclenche quand la réponse est VRAIMENT partie — on
     attrape ici les 5xx qui n'ont pas levé d'exception (reply.code(500)
     posé à la main par une route). Même clé anti-spam que onError pour
     ne pas doubler quand les deux se déclenchent. */
  app.addHook("onResponse", async (request, reply) => {
    const statut = reply.statusCode;
    if (statut < 500) return;
    const cle = construireCle(request, statut, undefined);
    const echantillon = `reply.code(${statut}) sans throw`;
    if (!faudraitAlerter(cle, echantillon)) return;
    envoyerAlerte(request, statut, undefined, echantillon);
  });
}

function envoyerAlerte(
  request: FastifyRequest,
  statut: number,
  erreur: Error | undefined,
  premierEchantillon: string
): void {
  const motif = request.routeOptions?.url ?? request.url.split("?")[0];
  /* À l'envoi, on n'a encore que 1 occurrence ; le compteur grimpe
     pendant les 5 min de la fenêtre. On laisse « +N occurrences
     possibles d'ici 5 min » pour que la lecture Telegram comprenne. */
  notifierTelegram(
    "securite",
    `⚠️ ${statut} serveur sur ${request.method} ${motif}`,
    [
      { label: "Statut", valeur: String(statut) },
      { label: "URL", valeur: request.url.split("?")[0] },
      {
        label: "Erreur",
        valeur: erreur?.name ? `${erreur.name}: ${erreur.message ?? ""}`.slice(0, 200) : "(reply.code nu)",
      },
      { label: "Première occurrence (extrait)", valeur: premierEchantillon.slice(0, 500) },
      "Les 5 prochaines minutes sur le même motif seront agrégées sans nouveau message.",
    ]
  );
}

/** Pour les tests : vider le cache d'anti-spam entre les cas. */
export function _reinitAntiSpamTests(): void {
  SEAUX.clear();
}
