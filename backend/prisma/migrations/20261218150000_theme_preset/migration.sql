-- ---------------------------------------------------------------------------
-- Preset de thème visuel (feuille de style complète, livrée avec le site).
--
-- Ajoute UNE colonne à SiteSetting : themePreset.
--
--   'defaut'     — thème Saham historique, celui qui vit dans shared/theme.css.
--                  Les quatre champs themePrimary / themeAccent / themeSurface /
--                  themeFontFamily restent appliqués par shared/site-config.js
--                  par-dessus — un admin qui veut juste changer une couleur
--                  n'est pas forcé de prendre un preset complet.
--   'pro-banque' — feuille /shared/themes/pro-banque.css chargée en plus. Elle
--                  REDÉFINIT toutes les variables, les rayons, le style des
--                  boutons, de la topbar et du login. Dans ce mode, les quatre
--                  champs couleur/police sont IGNORÉS par le frontend : un
--                  preset est un ensemble cohérent, panacher avec un hex choisi
--                  dans un autre contexte casserait la cohérence visuelle.
--
-- DEFAULT 'defaut' : les lignes déjà en base ne sont jamais réécrites et le
-- rendu reste rigoureusement identique tant qu'un administrateur n'a rien
-- changé. La liste des presets admis est tenue dans lib/siteConfig.ts et
-- dans la validation Zod de routes/adminSite.ts — une valeur écrite à la main
-- en dehors de cette liste retombe sur 'defaut' à la lecture.
-- ---------------------------------------------------------------------------

ALTER TABLE "SiteSetting"
  ADD COLUMN IF NOT EXISTS "themePreset" TEXT NOT NULL DEFAULT 'defaut';
