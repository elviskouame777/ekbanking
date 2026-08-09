-- ===========================================================================
-- CLOTURE DE COMPTE (2/2) — colonnes de demande et de decision
--
-- TOUTES LES COLONNES SONT NULLABLES ET SANS VALEUR PAR DEFAUT.
-- Les deux tables sont peuplees (84 titulaires, 29 comptes au moment de
-- l'ecriture) : une contrainte NOT NULL bloquerait le deploiement, et une
-- valeur par defaut mentirait sur des dossiers qui n'ont jamais rien demande.
-- « null » signifie exactement « aucune demande » / « pas de cloture ».
--
-- Ce fichier ne cite PAS la valeur d'enumeration 'CLOSED' ajoutee par la
-- migration precedente : c'est la condition pour qu'il passe dans sa propre
-- transaction (voir 20260809200000_cloture_enums).
--
-- « closedByAdminId » est une colonne SIMPLE, sans cle etrangere vers
-- "AdminUser" : declarer la relation cote Prisma imposerait d'ajouter un champ
-- inverse dans le modele AdminUser, que d'autres chantiers modifient au meme
-- moment. La trace qui fait foi reste "AuditLog" (CLOSE_USER / CLOSE_ACCOUNT,
-- avec actorId) ; cette colonne n'est qu'un raccourci d'affichage.
--
-- AUCUNE ECRITURE COMPTABLE N'EST CREEE, MODIFIEE NI SUPPRIMEE.
-- ===========================================================================

-- Demande du TITULAIRE (ne change aucun etat) et decision de la BANQUE.
ALTER TABLE "User" ADD COLUMN "closureRequestedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "closureRequestNote" TEXT;
ALTER TABLE "User" ADD COLUMN "closedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "closureReason" TEXT;
ALTER TABLE "User" ADD COLUMN "closedByAdminId" TEXT;

-- Cloture d'UN compte : la decision qui verifie le solde et les virements en cours.
ALTER TABLE "Account" ADD COLUMN "closedAt" TIMESTAMP(3);
ALTER TABLE "Account" ADD COLUMN "closureReason" TEXT;
ALTER TABLE "Account" ADD COLUMN "closedByAdminId" TEXT;
