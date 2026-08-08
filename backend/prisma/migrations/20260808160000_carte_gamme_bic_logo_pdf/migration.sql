-- ---------------------------------------------------------------------------
-- Gamme de carte, BIC de l'etablissement, et pilotage de l'affichage du logo.
--
-- Les quatre colonnes sont NULLABLES ou portent une VALEUR PAR DEFAUT : les
-- lignes deja en base ne sont jamais reecrites et le comportement observable
-- reste rigoureusement identique tant qu'un administrateur n'a rien change.
--
-- Aucune ecriture du grand livre n'est touchee ici : ce fichier n'ajoute que
-- des colonnes de presentation sur Card et SiteSetting.
-- ---------------------------------------------------------------------------

-- Gamme (couleur) de la carte. DEFAULT 'STANDARD' : les cartes existantes
-- gardent exactement le rendu vert qu'elles ont aujourd'hui.
ALTER TABLE "Card" ADD COLUMN IF NOT EXISTS "tier" TEXT NOT NULL DEFAULT 'STANDARD';

-- BIC / SWIFT imprime sur l'attestation d'IBAN. NULLABLE : tant qu'aucun code
-- n'est saisi, l'attestation continue de sortir SANS ligne BIC — on n'invente
-- jamais un code qui ferait rejeter un virement.
ALTER TABLE "SiteSetting" ADD COLUMN IF NOT EXISTS "bic" TEXT;

-- Interrupteur du logo sur les PDF. DEFAULT true = comportement actuel.
ALTER TABLE "SiteSetting" ADD COLUMN IF NOT EXISTS "pdfLogoEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Mode d'affichage de la marque : 'logo_et_nom' (defaut, comportement actuel)
-- ou 'logo_seul'. Le nom reste toujours dans l'arbre d'accessibilite.
ALTER TABLE "SiteSetting" ADD COLUMN IF NOT EXISTS "logoDisplayMode" TEXT NOT NULL DEFAULT 'logo_et_nom';
