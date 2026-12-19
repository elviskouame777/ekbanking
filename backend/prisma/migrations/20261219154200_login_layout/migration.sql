-- Pack 13.2 — Modèle de page de connexion sélectionnable depuis l'admin.
--
-- Ajoute une colonne `loginLayout` à SiteSetting. Chaque valeur pointe vers
-- une feuille de style complète dans /shared/login-layouts/<nom>.css qui
-- réorganise structurellement la page de connexion (split-screen, carte
-- glass, plein écran, QR-first, biométrie-first, etc.).
--
-- 'defaut' = aucune feuille chargée (c'est le style auth-split historique
-- défini dans client-app/style.css qui s'applique seul).
--
-- La liste des valeurs admises est tenue dans backend/src/lib/siteConfig.ts
-- (LOGIN_LAYOUTS_AUTORISES) ET dans la validation Zod de routes/adminSite.ts.
-- Une valeur écrite à la main en base hors de cette liste retombe sur
-- 'defaut' à la lecture (bornerLoginLayout).

ALTER TABLE "SiteSetting" ADD COLUMN "loginLayout" TEXT NOT NULL DEFAULT 'defaut';
