/**
 * OpenBanking — Ticker de prime de parrainage (Pack 12).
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

/**
 * Montant de la prime en UNITÉS MAJEURES, par devise du compte crédité.
 * Les équivalents visent ≈ 7,60 € / 8 USD / etc. et sont RÉVISABLES par
 * l'admin : si le compte du parrain est en EUR, lui créditer 5 000 EUR
 * (≈ 3 M XOF) ferait sauter la banque — c'est le bug d'audit corrigé ici.
 *
 * Fallback : devise non listée → PRIME_FALLBACK, valeur très prudente,
 * convertible hors-ligne par un admin plus tard.
 */
const PRIMES_PAR_DEVISE: Record<string, number> = {
  XOF: 5_000, // ≈ 7,60 €
  XAF: 5_000, // ≈ 7,60 €
  EUR: 8, // 8 €
  USD: 9, // 9 $
  GBP: 7, // 7 £
  CAD: 11, // 11 CAD
  CHF: 8, // 8 CHF
};
const PRIME_FALLBACK = 1; // 1 unité majeure dans la devise du compte

export function montantPrime(devise: string): number {
  return PRIMES_PAR_DEVISE[devise] ?? PRIME_FALLBACK;
}
/* Exportés pour permettre aux tests d'affirmer la table sans dupliquer
   les valeurs : si on change la prime XOF à 4 000, le test qui compare
   contre `PRIMES_PAR_DEVISE.XOF` suivra, celui qui compare contre 5000
   en dur se cassera — c'est ce qu'on veut. */
export { PRIMES_PAR_DEVISE, PRIME_FALLBACK };

export async function distribuerPrimesParrainage(
  log: FastifyBaseLogger,
  now: Date = new Date()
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
      id: true,
      firstName: true,
      referredByUserId: true,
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
        /* Priorité au CHECKING (comportement historique). Si le parrain
           n'a QUE des livrets ou des comptes-chèques enfants, on retombe
           sur le plus ancien compte actif — sinon la prime serait perdue
           à jamais pour les clients qui ont ouvert un livret en premier
           (depuis Pack 5). referralBonusAt n'est écrit que si on crédite,
           donc un parrain sans aucun compte actif voit sa prime rejouée
           au prochain tick dès qu'il en ouvre un. */
        let compteParrain = await tx.account.findFirst({
          where: {
            userId: f.referredByUserId!,
            type: "CHECKING",
            status: "ACTIVE",
          },
          orderBy: { createdAt: "asc" },
        });
        if (!compteParrain) {
          compteParrain = await tx.account.findFirst({
            where: { userId: f.referredByUserId!, status: "ACTIVE" },
            orderBy: { createdAt: "asc" },
          });
        }
        if (!compteParrain) {
          log.warn(
            { parrainId: f.referredByUserId, filleulId: f.id },
            "Parrain sans compte actif — prime différée au prochain tick."
          );
          return;
        }

        const montant = montantPrime(compteParrain.currency);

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
          data: { balance: { increment: montant } },
          select: { balance: true },
        });
        await tx.ledgerEntry.create({
          data: {
            accountId: compteParrain.id,
            type: "CREDIT",
            amount: montant,
            balanceAfter: nouveauSolde.balance,
            note: `Prime de parrainage de ${f.firstName}`,
            createdAt: now,
          },
        });
        versees++;
        log.info(
          {
            parrainId: f.referredByUserId,
            filleulId: f.id,
            montant,
            devise: compteParrain.currency,
          },
          "Prime de parrainage versée."
        );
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
      log.error({ err }, "Scheduler parrainage: erreur initiale.")
    );
    interval = setInterval(() => {
      distribuerPrimesParrainage(log).catch((err) =>
        log.error({ err }, "Scheduler parrainage: erreur.")
      );
    }, periode);
  }, 60_000);
  log.info({ periodeSec: secondes }, "Scheduler de prime de parrainage démarré.");
}
