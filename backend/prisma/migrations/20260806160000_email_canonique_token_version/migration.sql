-- ─────────────────────────────────────────────────────────────────────────────
-- 1. EMAIL CANONIQUE
--
-- La contrainte @unique de Postgres est SENSIBLE À LA CASSE : « Marie.Dupont@x »
-- et « marie.dupont@x » passaient pour deux titulaires distincts alors que c'est
-- la même boîte mail chez tous les fournisseurs réels. On canonise l'existant,
-- puis on pose un index unique sur lower(email) qui rend le trou définitivement
-- infranchissable, quoi que fasse le code applicatif.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1a. Doublons de casse déjà créés : on garde la ligne la PLUS ANCIENNE avec son
--     adresse canonique, et on neutralise les suivantes avec une adresse unique et
--     manifestement invalide. Rien n'est supprimé — l'administrateur retrouve ces
--     dossiers en cherchant « @doublon.invalide » et tranche au cas par cas.
--     Sur une base vierge ou saine, cette requête ne touche aucune ligne.
UPDATE "User" AS u
SET email = 'doublon-' || u.id || '@doublon.invalide'
FROM (
  SELECT id,
         row_number() OVER (PARTITION BY lower(email) ORDER BY "createdAt" ASC, id ASC) AS rang
  FROM "User"
) AS d
WHERE d.id = u.id AND d.rang > 1;

-- 1b. Canonisation de l'existant.
UPDATE "User" SET email = lower(email) WHERE email <> lower(email);

-- 1c. Filet définitif côté base (Prisma ne sait pas déclarer un index d'expression :
--     il est donc posé ici en SQL brut et n'apparaît pas dans schema.prisma).
CREATE UNIQUE INDEX "User_email_lower_key" ON "User" (lower(email));

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. GÉNÉRATION DE SESSION
--
-- Un changement de mot de passe n'invalidait aucun jeton déjà émis : l'intrus
-- gardait l'accès jusqu'à 12 h après le geste censé le chasser. Chaque jeton
-- porte désormais la génération qu'il a vue à l'émission.
-- ─────────────────────────────────────────────────────────────────────────────
ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. LIENS DE NOTIFICATION MORTS
--
-- /app/accounts.html et /app/documents.html n'ont jamais existé : le client qui
-- cliquait sortait de l'application sur du JSON 404. Les deux contenus visés
-- (liste des comptes, panneau « Mes documents ») sont sur le tableau de bord.
-- ─────────────────────────────────────────────────────────────────────────────
UPDATE "Notification"
SET href = '/app/dashboard.html'
WHERE href IN ('/app/accounts.html', '/app/documents.html');
