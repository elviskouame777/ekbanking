-- Rotation JWT : tokenVersion sur AdminUser + table TokenSetting singleton.
--
-- tokenVersion : même mécanique que pour User, un reset de mot de passe
-- incrémentera ce compteur et chassera les sessions du seul admin
-- concerné. Default 0 pour que les jetons déjà en circulation
-- (payload.tv absent → traité comme 0) restent valides.

ALTER TABLE "AdminUser" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- TokenSetting : singleton (id = 1). La ligne est insérée tout de suite
-- avec les quatre colonnes nulles — kill-switch inactif, pas de rotation
-- en cours. tokenSettings.ts lit par findUnique({ id: 1 }) et crée au
-- vol si la ligne manque.

CREATE TABLE "TokenSetting" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "clientInvalidBefore" TIMESTAMP(3),
  "adminInvalidBefore" TIMESTAMP(3),
  "previousSecretAcceptedUntil" TIMESTAMP(3),
  "lastRotationAt" TIMESTAMP(3),
  "lastRotationBy" TEXT,
  CONSTRAINT "TokenSetting_pkey" PRIMARY KEY ("id")
);

INSERT INTO "TokenSetting" ("id") VALUES (1);
