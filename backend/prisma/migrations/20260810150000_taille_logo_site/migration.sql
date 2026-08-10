-- ---------------------------------------------------------------------------
-- Taille d'affichage du logo du site, reglable par l'administrateur.
--
-- UNE SEULE COLONNE, AVEC UNE VALEUR PAR DEFAUT : 28 px est exactement la
-- hauteur ecrite en dur jusqu'ici dans shared/theme.css (.brand img). Les
-- lignes deja en base ne sont donc jamais reecrites et le rendu observable
-- reste rigoureusement identique tant qu'un administrateur n'a rien change.
--
-- PORTEE : l'AFFICHAGE A L'ECRAN seulement (barre de tete des trois frontends
-- et pied du site public). Les e-mails gardent leur plafond de 44 x 200 px
-- (lib/mailer.ts, qui n'agrandit jamais un logo) et les documents PDF gardent
-- leur cadre de 120 x 40 points (lib/pdf.ts) : aucun de ces deux rendus ne lit
-- cette colonne.
--
-- Aucune ecriture du grand livre n'est touchee ici : cette colonne est une
-- donnee de presentation posee sur SiteSetting.
-- ---------------------------------------------------------------------------

ALTER TABLE "SiteSetting" ADD COLUMN IF NOT EXISTS "logoHeightPx" INTEGER NOT NULL DEFAULT 28;
