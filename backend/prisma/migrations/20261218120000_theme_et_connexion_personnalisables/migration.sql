-- ---------------------------------------------------------------------------
-- Thème visuel et écran de connexion, réglables par l'administrateur.
--
-- Deux blocs de colonnes posées sur SiteSetting (singleton) :
--
-- 1) THÈME — quatre couleurs/fontes qui pilotent les tokens CSS déjà utilisés
--    partout dans shared/theme.css. Le frontend (shared/site-config.js) les
--    pose sur :root à chaque chargement, calcule les variantes hover / press /
--    soft par mélange avec blanc ou noir, et charge la Google Font choisie.
--    Les défauts reprennent EXACTEMENT les valeurs écrites en dur jusqu'ici
--    (#213A38, #5CA785, #F0EDDE, Montserrat) : les lignes déjà en base ne
--    sont jamais réécrites et le rendu reste rigoureusement identique tant
--    qu'un administrateur n'a rien changé.
--
-- 2) ÉCRAN DE CONNEXION — fond (image, dégradé de la primaire, ou aplat) et
--    deux textes d'accroche. Les deux textes sont NULLABLES : vides, les deux
--    login.html (client + admin) retombent sur heroTitle et tagline, déjà
--    affichés aujourd'hui. Mode `image` sans fichier téléversé ⇒ repli
--    automatique sur `degrade` (décidé une fois dans siteConfig.ts, comme le
--    repli déjà en place pour logoDisplayMode).
--
-- Aucune écriture du grand livre n'est touchée ici : toutes ces colonnes
-- sont des données de présentation.
-- ---------------------------------------------------------------------------

ALTER TABLE "SiteSetting"
  ADD COLUMN IF NOT EXISTS "themePrimary"       TEXT NOT NULL DEFAULT '#213A38',
  ADD COLUMN IF NOT EXISTS "themeAccent"        TEXT NOT NULL DEFAULT '#5CA785',
  ADD COLUMN IF NOT EXISTS "themeSurface"       TEXT NOT NULL DEFAULT '#F0EDDE',
  ADD COLUMN IF NOT EXISTS "themeFontFamily"    TEXT NOT NULL DEFAULT 'Montserrat',
  ADD COLUMN IF NOT EXISTS "loginBackgroundMode" TEXT NOT NULL DEFAULT 'degrade',
  ADD COLUMN IF NOT EXISTS "loginBackgroundUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "loginTitle"         TEXT,
  ADD COLUMN IF NOT EXISTS "loginSubtitle"      TEXT;
