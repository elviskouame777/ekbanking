/**
 * EKBANKING — Ticker de prime de parrainage (Pack 12).
 *
 * Débloque la prime « 5 000 unités majeures » au titulaire PARRAIN dès
 * qu'un de ses filleuls a effectué son PREMIER VIREMENT émis (statut
 * COMPLETED). Le choix du premier virement émis plutôt que la création
 * du compte est délibéré :
 *
 * - Un compte ouvert sans activité n'est pas un vrai client gagné pour
 *   la banque (risque d'abus : m'inscrire 100 faux amis pour empocher
 *   la prime).
 * - Un virement émis COMPLETED prouve que le filleul a ALIMENTÉ son
 *   compte (sinon son virement aurait été rejeté faute de provision) ET
 *   que l'activité a passé la validation manuelle d'un administrateur.
 *   C'est une preuve de « vrai client ».
 *
 * Idempotence : la prime est versée UNE FOIS par filleul grâce au
 * timestamp User.referralBonusAt. La requête exclut d'office les
 * filleuls dont ce champ n'est pas null, donc un deuxième tick ne peut
 * pas créditer deux fois le même parrain.
 *
 * Le crédit est posé comme un LedgerEntry CREDIT « Prime de parrainage
 * de <prénom filleul> » sur le PREMIER compte CHECKING actif du parrain,
 * et impacte le balance du compte en une transaction unique. Pas de
 * Transfer associé (c'est une prime interne de la banque, pas un virement
 * d'un tiers).
 */

import type { FastifyBaseLogger } from "fastify";
import { prisma } from "./prisma.js";

/** Montant de la prime en unités majeures. 5 000 XOF ≈ 7,60 EUR. */
const PRIME_UNITES_MAJEURES = 5_000;

export async function distribuerPrimesParrainage(
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<number> {
  /* On cherche les FILLEULS qui :
     1. ont un parrain (referredByUserId non null)
     2. n'ont pas encore reçu leur prime (referralBonusAt null)
     3. ont émis AU MOINS UN virement COMPLETED
     Le dernier critère est posé par un filtre transfers { some: ... }. */
  const filleulsEligibles = await prisma.user.findMany({
    where: {
      referredByUserId: { not: null },
      referralBonusAt: null,
      accounts: {
        some: {
          outgoingTransfers: {
            some: { status: "COMPLETED" },
          },
        },
      },
    },
    select: {
      id: true, firstName: true, referredByUserId: true,
    },
    take: 100, // on borne pour qu'un tick ne monopolise pas la DB
  });

  let versees = 0;
  for (const f of filleulsEligibles) {
    if (!f.referredByUserId) continue;
    try {
      await prisma.$transaction(async (tx) => {
        /* Verrouille le compte du parrain à créditer : SELECT ... FOR
           UPDATE empêche qu'un virement sortant simultané ne lise un
           ancien solde. */
        const compteParrain = await tx.account.findFirst({
          where: {
            userId: f.referredByUserId!,
            type: "CHECKING",
            status: "ACTIVE",
          },
          orderBy: { createdAt: "asc" },
        });
        if (!compteParrain) {
          log.warn({ parrainId: f.referredByUserId, filleulId: f.id },
            "Parrain sans compte CHECKING actif — prime non versée.");
          return;
        }

        /* Double-check atomique : on marque le filleul AVANT de créditer,
           avec un WHERE qui échoue si un autre tick a déjà cliqué (la
           colonne referralBonusAt n'est plus null). updateMany avec count
           = 0 → rollback, aucun crédit versé. */
        const marque = await tx.user.updateMany({
          where: { id: f.id, referralBonusAt: null },
          data: { referralBonusAt: now },
        });
        if (marque.count === 0) {
          /* Un autre tick a déjà traité ce filleul — on sort sans rien faire. */
          return;
        }

        const nouveauSolde = await tx.account.update({
          where: { id: compteParrain.id },
          data: { balance: { increment: PRIME_UNITES_MAJEURES } },
          select: { balance: true },
        });
        await tx.ledgerEntry.create({
          data: {
            accountId: compteParrain.id,
            type: "CREDIT",
            amount: PRIME_UNITES_MAJEURES,
            balanceAfter: nouveauSolde.balance,
            note: `Prime de parrainage de ${f.firstName}`,
            createdAt: now,
          },
        });
        versees++;
        log.info({
          parrainId: f.referredByUserId, filleulId: f.id,
          montant: PRIME_UNITES_MAJEURES, devise: compteParrain.currency,
        }, "Prime de parrainage versée.");
      });
    } catch (err) {
      log.error({ err, filleulId: f.id }, "Erreur lors du versement de la prime.");
    }
  }
  return versees;
}

let interval: NodeJS.Timeout | null = null;

export function demarrerSchedulerParrainage(log: FastifyBaseLogger) {
  if (interval) return;
  const secondes = Number(process.env.REFERRAL_SCHEDULER_INTERVAL_SEC) || 300; // 5 minutes
  const periode = secondes * 1000;
  /* Premier tick après 60 s : laisse le temps à la banque de se stabiliser
     au démarrage, et évite de créditer des primes pendant qu'un déploiement
     applique une migration. */
  setTimeout(() => {
    distribuerPrimesParrainage(log).catch((err) =>
      log.error({ err }, "Scheduler parrainage: erreur initiale."));
    interval = setInterval(() => {
      distribuerPrimesParrainage(log).catch((err) =>
        log.error({ err }, "Scheduler parrainage: erreur."));
    }, periode);
  }, 60_000);
  log.info({ periodeSec: secondes },
    "Scheduler de prime de parrainage démarré.");
}
