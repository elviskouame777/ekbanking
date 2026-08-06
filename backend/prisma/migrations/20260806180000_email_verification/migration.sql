-- ─────────────────────────────────────────────────────────────────────────────
-- VÉRIFICATION DE L'ADRESSE EMAIL À L'INSCRIPTION
--
-- Jusqu'ici, n'importe qui pouvait ouvrir un dossier avec l'adresse d'un tiers :
-- rien ne prouvait que le demandeur possédait bien la boîte mail déclarée.
--
-- Les quatre colonnes sont NULLABLES : aucune valeur par défaut n'est nécessaire
-- et la migration ne peut donc pas échouer sur une table déjà peuplée.
-- ─────────────────────────────────────────────────────────────────────────────

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "verificationExpiresAt" TIMESTAMP(3),
ADD COLUMN     "verificationSentAt" TIMESTAMP(3),
ADD COLUMN     "verificationTokenHash" TEXT;

-- CreateIndex
-- Unique : deux dossiers ne peuvent pas porter le même jeton. Postgres autorise
-- autant de NULL que voulu dans un index unique, donc les comptes sans jeton en
-- cours (la quasi-totalité) ne s'y gênent pas.
CREATE UNIQUE INDEX "User_verificationTokenHash_key" ON "User"("verificationTokenHash");

-- ─────────────────────────────────────────────────────────────────────────────
-- REPRISE DE L'EXISTANT — indispensable.
--
-- Les dossiers déjà ouverts en production ont été créés AVANT que la
-- vérification existe : leurs titulaires n'ont jamais reçu de lien et n'ont
-- aucun moyen d'en recevoir un rétroactivement. Sans cette reprise, toute la
-- clientèle actuelle basculerait « email NON vérifié » au prochain déploiement,
-- et l'administrateur verrait sa file d'attente et sa liste de clients se
-- couvrir d'alertes qui ne correspondent à aucun risque réel.
--
-- On les considère donc vérifiés à leur date de création. La nouvelle exigence
-- ne s'applique qu'aux inscriptions POSTÉRIEURES à cette migration.
-- ─────────────────────────────────────────────────────────────────────────────
UPDATE "User" SET "emailVerifiedAt" = "createdAt" WHERE "emailVerifiedAt" IS NULL;
