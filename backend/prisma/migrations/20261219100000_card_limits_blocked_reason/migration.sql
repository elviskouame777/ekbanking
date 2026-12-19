-- Pack 2 — Cartes : plafonds client et traçage opposition
--
-- Ajoute 4 champs de plafonds (null = pas de limite), 2 champs de traçage
-- d'opposition (date + motif), et un lien replacedById pour relier une
-- carte remplacée à sa nouvelle version.
--
-- Rétrocompatible : tous les champs sont nullables, aucune donnée existante
-- n'est touchée. Les cartes déjà émises gardent "pas de plafond" (null) et
-- "jamais bloquée" (null), ce qui reproduit le comportement actuel.

ALTER TABLE "Card" ADD COLUMN "limitDailyPaymentCents" INTEGER;
ALTER TABLE "Card" ADD COLUMN "limitDailyWithdrawCents" INTEGER;
ALTER TABLE "Card" ADD COLUMN "limitDailyOnlineCents" INTEGER;
ALTER TABLE "Card" ADD COLUMN "limitMonthlyPaymentCents" INTEGER;

ALTER TABLE "Card" ADD COLUMN "blockedAt" TIMESTAMP(3);
ALTER TABLE "Card" ADD COLUMN "blockedReason" TEXT;
ALTER TABLE "Card" ADD COLUMN "replacedById" TEXT;

-- Un replacedById pointe au plus sur une seule carte (1:1 opt-in), d'où
-- l'index unique. ON DELETE SET NULL : si on supprime la carte neuve (cas
-- exceptionnel d'une erreur de saisie admin), l'ancienne carte perd juste
-- son pointeur, rien d'autre.
CREATE UNIQUE INDEX "Card_replacedById_key" ON "Card"("replacedById");
ALTER TABLE "Card" ADD CONSTRAINT "Card_replacedById_fkey"
  FOREIGN KEY ("replacedById") REFERENCES "Card"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
