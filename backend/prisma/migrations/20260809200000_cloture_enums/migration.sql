-- ===========================================================================
-- CLOTURE DE COMPTE (1/2) — la valeur CLOSED des deux enumerations
--
-- POURQUOI CE FICHIER NE CONTIENT QUE DES « ALTER TYPE ».
-- Postgres interdit d'UTILISER une valeur d'enumeration dans la meme
-- transaction que celle qui l'a ajoutee, et « prisma migrate deploy » enveloppe
-- CHAQUE fichier de migration dans une transaction. Toute instruction qui
-- ecrirait 'CLOSED' (valeur par defaut, mise a jour de donnees, contrainte
-- CHECK) echouerait donc ici. Les COLONNES arrivent dans la migration suivante,
-- 20260809200100_cloture_champs, et aucune ne cite la nouvelle valeur.
--
-- « IF NOT EXISTS » rend le fichier rejouable : reappliquer la migration sur une
-- base ou la valeur existe deja ne casse pas le deploiement.
--
-- AUCUNE DONNEE N'EST TOUCHEE : ajouter une valeur a une enumeration ne modifie
-- aucune ligne existante. Aucune ecriture comptable n'est creee, modifiee ni
-- supprimee par cette migration ni par la suivante.
-- ===========================================================================

ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'CLOSED';

ALTER TYPE "AccountStatus" ADD VALUE IF NOT EXISTS 'CLOSED';
