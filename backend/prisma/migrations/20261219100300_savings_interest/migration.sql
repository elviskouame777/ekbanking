-- Pack 5 — Livret rémunéré : intérêt annuel crédité mensuellement.
--
-- Deux colonnes sur Account :
--   · interestRateAnnualBps : taux en points de base (1 bps = 0,01 %)
--     Zéro par défaut → aucun impact sur les comptes existants.
--   · interestLastCreditedAt : date du dernier crédit (idempotence).
--
-- Rétrocompatible : les colonnes sont nullable (pour la seconde) ou avec
-- default 0 (pour la première). Aucune donnée existante touchée.

ALTER TABLE "Account" ADD COLUMN "interestRateAnnualBps" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Account" ADD COLUMN "interestLastCreditedAt" TIMESTAMP(3);
