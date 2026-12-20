-- Fond de login : défaut « aucun » au lieu de « degrade »
--
-- Le mode « degrade » applique un gradient vert foncé en style inline sur
-- .auth-container via site-config.js. Ce mode est pensé pour être combiné
-- avec un preset de thème qui force les textes du formulaire en clair.
-- Sur le preset « defaut » (livré au 1er boot), les textes restent sombres
-- et deviennent ILLISIBLES sur le gradient vert foncé.
--
-- On repasse donc le défaut à « aucun » (= ne pas toucher au fond,
-- comportement historique d'avant que ces champs n'existent).
--
-- Rattrape AUSSI les installations existantes où la DB a encore l'ancien
-- défaut (toutes les installs 1-clic faites avant ce fix) : UPDATE seulement
-- les lignes où loginBackgroundUrl est NULL (pas d'image uploadée) et
-- aucune personnalisation n'a été faite — critère : la valeur est encore
-- exactement 'degrade' ET loginBackgroundUrl est vide. Les admins qui ont
-- VOLONTAIREMENT choisi « degrade » depuis l'UI et uploadé une image ou
-- changé autre chose ne sont pas touchés : seuls les défauts le sont.

ALTER TABLE "SiteSetting"
  ALTER COLUMN "loginBackgroundMode" SET DEFAULT 'aucun';

UPDATE "SiteSetting"
SET "loginBackgroundMode" = 'aucun'
WHERE "loginBackgroundMode" = 'degrade'
  AND "loginBackgroundUrl" IS NULL
  AND "loginTitle" IS NULL
  AND "loginSubtitle" IS NULL;
