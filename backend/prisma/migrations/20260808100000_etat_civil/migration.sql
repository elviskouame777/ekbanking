-- État civil du titulaire (connaissance du client).
-- Quatre colonnes NULLABLES ajoutées à une table peuplée : aucune ligne
-- existante n'est réécrite, aucun verrou long, la migration passe sur une base
-- en service. Ces informations sont recueillies par le conseiller à
-- l'ouverture, elles ne peuvent donc pas être obligatoires à l'inscription.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "birthDate" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "birthPlace" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "nationality" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "idDocumentNumber" TEXT;
