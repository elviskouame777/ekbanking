-- Pack 3 — Virement programmé récurrent + instantané
--
-- Ajoute :
--   · SCHEDULED à l'enum TransferStatus (virement en attente de sa date d'exécution)
--   · scheduledFor : date future d'exécution (null = immédiat)
--   · recurringFreq + recurringUntil : répétition (WEEKLY, MONTHLY, QUARTERLY, YEARLY)
--   · parentTransferId : lien vers le premier virement de la série récurrente
--   · isInstantRequested : flag UI « urgent » affiché dans la file admin
--
-- Rétrocompatible : tous les nouveaux champs sont nullables ou ont un default,
-- aucune donnée existante n'est touchée.

ALTER TYPE "TransferStatus" ADD VALUE 'SCHEDULED';

ALTER TABLE "Transfer" ADD COLUMN "scheduledFor" TIMESTAMP(3);
ALTER TABLE "Transfer" ADD COLUMN "recurringFreq" TEXT;
ALTER TABLE "Transfer" ADD COLUMN "recurringUntil" TIMESTAMP(3);
ALTER TABLE "Transfer" ADD COLUMN "parentTransferId" TEXT;
ALTER TABLE "Transfer" ADD COLUMN "isInstantRequested" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "Transfer_scheduledFor_idx" ON "Transfer"("scheduledFor");
CREATE INDEX "Transfer_parentTransferId_idx" ON "Transfer"("parentTransferId");

-- ON DELETE SET NULL : si on supprime le parent d'une série, les occurrences
-- gardent leur existence mais perdent le lien (pas de cascade destructive).
ALTER TABLE "Transfer" ADD CONSTRAINT "Transfer_parentTransferId_fkey"
  FOREIGN KEY ("parentTransferId") REFERENCES "Transfer"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
