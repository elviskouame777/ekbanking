-- ---------------------------------------------------------------------------
-- Virement par pays : coordonnees bancaires locales du beneficiaire.
--
-- Le client choisit le PAYS du beneficiaire ; le canal (SEPA, SWIFT, norme
-- locale canadienne ou americaine) en est deduit au serveur et enregistre.
--
-- TOUTES les colonnes ajoutees ici sont NULLABLES et SANS VALEUR PAR DEFAUT.
-- C'est ce qui garantit qu'aucun beneficiaire deja enregistre n'est reetiquete :
-- un carnet existant n'a ni pays ni canal, il continue de fonctionner par IBAN
-- ou par nom de banque exactement comme avant (routes/transfers.ts conserve la
-- branche « heritage » pour ces lignes-la). Un ADD COLUMN nullable sans defaut
-- ne reecrit pas la table : pas de verrou au-dela des metadonnees.
--
-- Aucune ecriture du grand livre n'est touchee : les coordonnees d'un
-- beneficiaire et l'acheminement d'un ordre sont des donnees de routage, pas
-- des montants. lib/ledger.ts n'est ni lu ni modifie par ce chantier.
-- ---------------------------------------------------------------------------

-- ── Carnet de beneficiaires ────────────────────────────────────────────────

-- Pays du beneficiaire (ISO 3166-1 alpha-2) et canal DEDUIT de ce pays.
-- Le canal est stocke et non recalcule a l'affichage : si la table des pays
-- evolue, l'acheminement d'un beneficiaire deja enregistre ne doit pas changer
-- sous les pieds du client.
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "country" TEXT;
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "channel" TEXT;

-- BIC / code SWIFT de la banque du beneficiaire (obligatoire hors SEPA).
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "bic" TEXT;

-- Canada : numero de transit (5 chiffres) et numero d'institution (3 chiffres).
-- Ni l'un ni l'autre ne porte de cle de controle : seule leur forme est verifiee,
-- et l'interface le dit au client au lieu d'afficher un « verifie » mensonger.
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "transitNumber" TEXT;
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "institutionNumber" TEXT;

-- Etats-Unis : routing number ABA. Il porte, LUI, une cle de controle reelle
-- (somme ponderee 3-7-1 modulo 10), verifiee avant enregistrement.
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "routingNumber" TEXT;

-- Numero de compte ETRANGER (Canada, Etats-Unis, pays sans IBAN).
-- COLONNE DISTINCTE de "accountNumber", qui sert de cle de recherche d'un compte
-- OpenBanking : y ranger un numero etranger le ferait chercher — et parfois
-- trouver — parmi les comptes internes.
ALTER TABLE "Beneficiary" ADD COLUMN IF NOT EXISTS "foreignAccountNumber" TEXT;

-- ── Instantane porte par le virement ───────────────────────────────────────
-- Meme raison que "beneficiaryName" et "beneficiaryIban", qui existent deja :
-- un beneficiaire peut etre supprime du carnet alors que le virement demeure.
-- Sans instantane, un avis de virement reimprime plus tard n'aurait plus aucune
-- coordonnee a montrer.
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryCountry" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryChannel" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryBic" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryBankName" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryTransitNumber" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryInstitutionNumber" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryRoutingNumber" TEXT;
ALTER TABLE "Transfer" ADD COLUMN IF NOT EXISTS "beneficiaryForeignAccountNumber" TEXT;
