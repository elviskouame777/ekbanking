/**
 * Pack 5 — Ticker de crédit des intérêts sur les livrets rémunérés.
 *
 * Tourne toutes les heures (configurable) et crédite les intérêts dus aux
 * comptes SAVINGS dont `interestRateAnnualBps > 0`, une fois par mois civil.
 *
 * Idempotence : on compare `interestLastCreditedAt` au mois courant (AAAA-MM).
 * Un restart au milieu du mois ne crédite PAS une deuxième fois ; un restart
 * après un arrêt long rattrape automatiquement le mois manqué.
 *
 * Choix de granularité :
 * - Crédit MENSUEL, pas quotidien : conforme à la pratique des livrets grand
 *   public, évite les écritures journalières au grand livre pour 0.0001% qui
 *   gonfleraient l'historique sans valeur pour le titulaire.
 * - Taux annuel appliqué pro rata : taux_mois = taux_annuel / 12. Formule
 *   simple (pas de capitalisation quotidienne) — cohérente avec l'affichage
 *   courant « 3 % par an ».
 *
 * Écriture au grand livre : le crédit passe par ledger.creditAccount qui pose
 * déjà le verrou de ligne, met à jour balance et écrit une LedgerEntry avec
 * `note: "Intérêts du mois ..."`. Pas de Transfer associé (ce n'est pas un
 * mouvement entre comptes, c'est un crédit interne).
 */

import type { FastifyBaseLogger } from "fastify";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

export interface InterestTickResult {
  comptesTraites: number;
  credites: number;
  totalCreditsCents: bigint;
  erreurs: number;
}

/** Retourne 'AAAA-MM' pour une date donnée (clé d'idempotence mensuelle). */
function moisKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * Crédite les intérêts du mois courant à tous les livrets éligibles qui
 * ne les ont pas encore reçus ce mois-ci.
 *
 * Éligibilité :
 *  · type = SAVINGS
 *  · status = ACTIVE (pas BLOCKED, pas CLOSED)
 *  · interestRateAnnualBps > 0
 *  · balance > 0 (on ne crédite pas un livret vide ou négatif)
 *  · interestLastCreditedAt est nul OU dans un mois antérieur
 *
 * Idempotent : appelé plusieurs fois dans le mois, il n'agit qu'une fois
 * par compte (idempotence par le filtre `interestLastCreditedAt`).
 */
export async function crediterInteretsDuMois(
  log: FastifyBaseLogger,
  now: Date = new Date()
): Promise<InterestTickResult> {
  const moisCourant = moisKey(now);
  const livrets = await prisma.account.findMany({
    where: {
      type: "SAVINGS",
      status: "ACTIVE",
      interestRateAnnualBps: { gt: 0 },
      balance: { gt: 0 },
    },
    select: {
      id: true,
      balance: true,
      currency: true,
      interestRateAnnualBps: true,
      interestLastCreditedAt: true,
    },
  });

  let credites = 0;
  let erreurs = 0;
  let total = 0n;

  for (const livret of livrets) {
    /* Déjà crédité ce mois-ci : on saute. */
    if (livret.interestLastCreditedAt && moisKey(livret.interestLastCreditedAt) === moisCourant) {
      continue;
    }

    /* Montant d'intérêt du mois = balance × taux_annuel_bps / 10 000 / 12.
       Decimal pour garder la précision 18,2 sans flottant. Le résultat est
       arrondi à 2 décimales (la devise du compte dicte la granularité, et
       EKBANKING utilise toujours 2 décimales dans Decimal(18,2)). */
    const tauxMensuel = new Prisma.Decimal(livret.interestRateAnnualBps)
      .div(10_000)
      .div(12);
    const montant = livret.balance.mul(tauxMensuel).toDecimalPlaces(2);

    /* Un taux très bas sur une petite balance peut arrondir à 0 : on
       passe le mois sans crédit — mais on met à jour la date pour que la
       prochaine vérification ne reprenne pas ce mois-ci. */
    if (montant.isZero()) {
      await prisma.account.update({
        where: { id: livret.id },
        data: { interestLastCreditedAt: now },
      });
      continue;
    }

    try {
      /* Transaction : lecture balance → écriture balance + ledger entry +
         marquage de la date, le tout atomique. On n'utilise pas
         creditAccount de ledger.ts (il attend une transaction externe et
         un verrou — ici on ne passe PAS par un Transfer, on fait un
         crédit interne). */
      await prisma.$transaction(async (tx) => {
        /* Vérification du statut dans la transaction : pas de verrou
           nécessaire ici parce que l'update suivant utilise `increment`,
           qui compile en `SET balance = balance + x` côté Postgres —
           atomique au niveau de la ligne, immunisé contre les lost-updates
           que produirait un `findUnique → calcul → update` concurrent
           avec un virement sortant dans sa propre transaction. */
        const compte = await tx.account.findUnique({
          where: { id: livret.id },
          select: { status: true },
        });
        if (!compte || compte.status !== "ACTIVE") return;

        const majoree = await tx.account.update({
          where: { id: livret.id },
          data: {
            balance: { increment: montant },
            interestLastCreditedAt: now,
          },
          select: { balance: true },
        });
        await tx.ledgerEntry.create({
          data: {
            accountId: livret.id,
            type: "CREDIT",
            amount: montant,
            balanceAfter: majoree.balance,
            note: `Intérêts du mois ${moisCourant}`,
          },
        });
      });
      credites++;
      /* Convertir en centimes pour le compteur global (sans perdre la
         précision). `montant` est en unités de la devise. */
      total += BigInt(montant.mul(100).toFixed(0));
    } catch (err) {
      erreurs++;
      log.error({ err, accountId: livret.id }, "Échec crédit d'intérêts");
    }
  }

  return { comptesTraites: livrets.length, credites, totalCreditsCents: total, erreurs };
}

/**
 * Démarre le ticker. Appelé une fois au démarrage du backend.
 * Retourne une fonction d'arrêt (utile pour les tests ou shutdown propre).
 */
export function demarrerSchedulerInterets(log: FastifyBaseLogger): () => void {
  const intervalSec = Math.max(
    60,
    parseInt(process.env.INTEREST_SCHEDULER_INTERVAL_SEC ?? "3600", 10) || 3600
  );
  log.info({ intervalSec }, "Ticker d'intérêts sur livrets démarré");

  let enCours = false;
  const tick = async () => {
    if (enCours) return;
    enCours = true;
    try {
      const r = await crediterInteretsDuMois(log);
      if (r.credites > 0 || r.erreurs > 0) {
        log.info(r, "Intérêts du mois traités");
      }
    } catch (err) {
      log.error({ err }, "Tick scheduler d'intérêts échoué");
    } finally {
      enCours = false;
    }
  };

  /* Premier tick 30 s après démarrage : rattrape un mois manqué sans
     retarder la mise en service du backend. */
  const premier = setTimeout(tick, 30_000);
  const periodique = setInterval(tick, intervalSec * 1_000);

  return () => {
    clearTimeout(premier);
    clearInterval(periodique);
  };
}
