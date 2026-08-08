-- Dossier d'ouverture de compte (entrée en relation).
--
-- Dix-sept colonnes NULLABLES ajoutées à une table peuplée : aucune ligne
-- existante n'est réécrite, aucun verrou long, la migration passe sur une base
-- en service. La clientèle antérieure à ce formulaire garde ses colonnes à
-- null et continue de se connecter exactement comme avant.
--
-- ⚠️ AUCUNE CONTRAINTE NOT NULL, ET C'EST DÉLIBÉRÉ. Le téléphone et les
-- informations d'ouverture sont OBLIGATOIRES — mais dans la validation du
-- formulaire et du schéma zod de POST /api/auth/client/register, pas dans la
-- colonne. Une contrainte NOT NULL rendrait invalides d'un seul coup toutes les
-- lignes déjà en base (dont celles sans téléphone) et bloquerait ce déploiement.
--
-- IF NOT EXISTS partout : cette migration doit pouvoir être rejouée sans échouer
-- sur une base où elle est passée à moitié.

-- Pays de l'indicatif téléphonique (ISO 3166-1 alpha-2). Conservé à part car un
-- indicatif ne se redéduit pas d'un numéro : +1 vaut pour neuf pays, +7 pour deux.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "phoneCountry" TEXT;

-- Adresse postale du titulaire.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "addressLine1" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "addressLine2" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "postalCode" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "city" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "country" TEXT;

-- Pays de résidence FISCALE, distinct de la résidence et de la nationalité.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "taxResidenceCountry" TEXT;

-- Situation professionnelle et revenus. Codes de lib/accountOpening.ts, jamais
-- les libellés : un libellé se réécrit sans changer le sens des fiches déjà
-- enregistrées.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "employmentStatus" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "occupation" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "employerName" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "incomeBracket" TEXT;

-- Objet du compte.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "accountPurpose" TEXT;

-- Personne politiquement exposée. BOOLEAN NULLABLE ET SANS DÉFAUT : trois états
-- utiles. null = la question n'a jamais été posée (clientèle antérieure),
-- false = le titulaire a répondu non, true = il a répondu oui. Un DEFAULT false
-- transformerait des centaines de dossiers jamais interrogés en déclarations
-- négatives, c'est-à-dire en affirmations que personne n'a faites.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "politicallyExposed" BOOLEAN;

-- Pièce d'identité : le numéro existait déjà (migration 20260808100000), son
-- type, son pays d'émission et sa validité manquaient.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "idDocumentType" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "idDocumentCountry" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "idDocumentExpiresAt" TIMESTAMP(3);

-- Déclaration sur l'honneur d'exactitude, cochée au dépôt du dossier. C'est
-- aussi le seul repère qui distingue « dossier jamais renseigné » (null) de
-- « dossier renseigné, champs facultatifs laissés vides ».
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "kycDeclaredAt" TIMESTAMP(3);
