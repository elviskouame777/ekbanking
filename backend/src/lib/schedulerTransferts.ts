/**
 * Pack 3 — Ticker de promotion des virements programmés.
 *
 * Scanne régulièrement les virements en status SCHEDULED dont scheduledFor
 * est passé, et les promeut en PENDING : ils apparaissent alors dans la
 * file de validation admin normale (progress: 10).
 *
 * Pourquoi un ticker plutôt qu'un vrai cron système :
 * - OpenBanking s'installe en un `docker compose up` : exiger un cron sur
 *   l'hôte ajouterait une dépendance opérationnelle que l'utilisateur
 *   d'EKPanel n'a pas forcément.
 * - Un setInterval dans le process backend fonctionne dès le conteneur
 *   lancé, sans configuration. Si le conteneur redémarre, le premier tick
 *   rattrape toutes les échéances manquées (scheduledFor dans le passé).
 *
 * Pourquoi un délai de 60 s par défaut :
 * - La granularité humaine d'un virement programmé se compte en heures,
 *   pas en secondes. 60 s suffit largement et reste économe en requêtes.
 * - Modifiable via la variable d'environnement SCHEDULER_INTERVAL_SEC si
 *   l'exploitant veut une précision à la seconde ou une charge plus faible.
 *
 * Verrouillage : un setInterval ne peut pas se chevaucher avec lui-même ici
 * parce qu'on await chaque tick avant de replanifier. Si plusieurs instances
 * backend tournent (scale horizontal), chaque instance exécute le tick en
 * parallèle — mais updateMany avec where { status: "SCHEDULED" } sur un
 * virement donné ne peut réussir qu'une fois (optimistic locking Postgres).
 * Le doublon qui perdrait la course mettrait à jour 0 lignes et n'ira pas
 * plus loin : c'est le même mécanisme que celui utilisé dans advance.
 */

import type { FastifyBaseLogger } from "fastify";
import { prisma } from "./prisma.js";

export interface PromotionResult {
  promus: number;
  erreurs: number;
}

/**
 * Un tick : promeut tous les virements dont la date d'exécution est passée.
 * Retourne les compteurs pour journalisation ou tests.
 */
export async function promouvoirVirementsEcheancesPassees(
  log: FastifyBaseLogger,
  now: Date = new Date()
): Promise<PromotionResult> {
  const candidats = await prisma.transfer.findMany({
    where: {
      status: "SCHEDULED",
      scheduledFor: { lte: now },
    },
    select: { id: true },
    take: 500, // garde-fou : si 10 000 virements sont en retard on les traite par salves
  });

  let promus = 0;
  let erreurs = 0;
  for (const { id } of candidats) {
    try {
      /* Revendication optimiste : on met à jour UNIQUEMENT si le virement est
         toujours SCHEDULED (un autre worker, un appel manuel ou une annulation
         client a pu passer). updateMany retourne count: 0 dans ce cas. */
      const r = await prisma.transfer.updateMany({
        where: { id, status: "SCHEDULED" },
        data: { status: "PENDING" },
      });
      if (r.count === 1) promus++;
    } catch (err) {
      erreurs++;
      log.error({ err, id }, "Échec promotion virement SCHEDULED → PENDING");
    }
  }
  return { promus, erreurs };
}

/**
 * Démarre le ticker. Appelé une fois au démarrage du backend.
 * Retourne une fonction d'arrêt pour les tests / graceful shutdown.
 */
export function demarrerSchedulerVirements(log: FastifyBaseLogger): () => void {
  const intervalSec = Math.max(5, parseInt(process.env.SCHEDULER_INTERVAL_SEC ?? "60", 10) || 60);
  log.info({ intervalSec }, "Ticker de virements programmés démarré");

  let enCours = false;
  const tick = async () => {
    if (enCours) return; // protection supplémentaire contre un tick qui déborderait
    enCours = true;
    try {
      const r = await promouvoirVirementsEcheancesPassees(log);
      if (r.promus > 0 || r.erreurs > 0) {
        log.info(r, "Virements programmés traités");
      }
    } catch (err) {
      log.error({ err }, "Tick scheduler échoué");
    } finally {
      enCours = false;
    }
  };

  /* Premier tick 5 s après démarrage pour rattraper les retards accumulés
     pendant que le serveur était arrêté, sans retarder la mise en service. */
  const premier = setTimeout(tick, 5_000);
  const periodique = setInterval(tick, intervalSec * 1_000);

  return () => {
    clearTimeout(premier);
    clearInterval(periodique);
  };
}
