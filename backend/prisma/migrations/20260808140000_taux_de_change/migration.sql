-- Table des taux de change, pour l'affichage d'une contre-valeur a cote du
-- solde d'un compte tenu dans une devise autre que celle de la banque.
-- Colonne NULLABLE : aucune ligne existante n'est reecrite, et l'absence de
-- taux signifie simplement « pas de contre-valeur affichee ».
ALTER TABLE "SiteSetting" ADD COLUMN IF NOT EXISTS "fxRates" TEXT;
