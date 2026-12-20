-- Rebranding : la marque par défaut passe de « EK | BANKING » à « Open | Banking ».
--
-- Change le DÉFAUT de SiteSetting.brandPrefix et SiteSetting.brandSuffix pour
-- les futures lignes. Pour la ligne singleton d'une install EXISTANTE, on ne
-- met à jour QUE si la valeur est encore littéralement l'ancien défaut : un
-- SUPERADMIN qui a remis « EK » / « BANKING » explicitement se verra écrasé,
-- mais ce cas est marginal (il a probablement tapé un nom à lui). Les autres
-- lignes avec un nom choisi restent intactes.

ALTER TABLE "SiteSetting" ALTER COLUMN "brandPrefix" SET DEFAULT 'Open';
ALTER TABLE "SiteSetting" ALTER COLUMN "brandSuffix" SET DEFAULT 'Banking';

UPDATE "SiteSetting"
   SET "brandPrefix" = 'Open',
       "brandSuffix" = 'Banking'
 WHERE "brandPrefix" = 'EK' AND "brandSuffix" = 'BANKING';
