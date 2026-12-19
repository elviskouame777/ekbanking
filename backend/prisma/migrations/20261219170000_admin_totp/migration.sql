-- Double authentification (TOTP) opt-in pour les administrateurs.
--
-- Colonnes nullables : les admins existants restent au seul mot de passe
-- jusqu'à ce qu'ils enrôlent la 2FA depuis leur page « Sécurité ».
-- Aucune dispense côté admin (voir schema.prisma pour le raisonnement).

ALTER TABLE "AdminUser"
  ADD COLUMN "totpSecretEncrypted" TEXT,
  ADD COLUMN "totpEnabledAt" TIMESTAMP(3),
  ADD COLUMN "totpBackupCodesHashed" TEXT;
