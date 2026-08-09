-- ===========================================================================
-- CODE DE CONNEXION CLIENT A SIX CHIFFRES (clavier melange)
--
-- Deux colonnes, toutes deux NULLABLES ET SANS DEFAUT. C'est un pur
-- ALTER TABLE ... ADD COLUMN : pas de reecriture de table, pas de verrou
-- au-dela des metadonnees, aucune ligne existante invalidee.
--
-- NULL a un sens METIER et non « valeur manquante » : « ce client n'a pas
-- encore de code ». Il continue alors de se connecter avec son MOT DE PASSE,
-- sans date butoir cote serveur. Aucun titulaire ne peut donc se retrouver
-- dehors du fait de ce deploiement — ce qui serait la faute la plus grave
-- possible ici, aucun SMTP n'etant branche sur cette banque pour transmettre
-- ou reinitialiser quoi que ce soit automatiquement.
--
-- Des que loginCodeHash est renseigne, le mot de passe cesse d'etre une PORTE
-- DE CONNEXION (routes/auth.ts) sans cesser d'exister : il reste la preuve
-- forte exigee pour changer d'email, poser le code PIN ou enroler une nouvelle
-- application d'authentification.
--
-- Le contenu est une empreinte bcrypt cout 12, comme passwordHash : le code
-- n'est jamais stocke en clair, jamais journalise, jamais renvoye.
--
-- Le grand livre (LedgerEntry) et les montants ne sont touches par rien ici :
-- ce chantier ne concerne que l'authentification.
-- ===========================================================================

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "loginCodeHash" TEXT;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "loginCodeUpdatedAt" TIMESTAMP(3);
