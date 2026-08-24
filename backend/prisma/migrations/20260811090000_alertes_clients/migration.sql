-- ===========================================================================
-- ALERTES CLIENTS — la banque s'adresse a L'ECRAN, pas a la boite de reception
--
-- DEUX TABLES NEUVES, AUCUNE COLONNE AJOUTEE A UNE TABLE EXISTANTE. Rien n'est
-- reecrit, aucune ligne deja en base n'est invalidee, aucun verrou au-dela des
-- metadonnees. Le grand livre ("LedgerEntry"), les comptes et les montants ne
-- sont touches par rien ici : une alerte est un texte affiche, elle ne deplace
-- pas un centime.
--
-- Horodatage 20260811090000, STRICTEMENT au-dessus du dernier utilise
-- (20260810150000_taille_logo_site) et distinct de tous les autres. Ce depot
-- contient deja trois paires de migrations partageant le meme horodatage, dont
-- l'ordre ne tient qu'a l'ordre alphabetique du suffixe : on ne l'imite pas.
--
-- Fichier ecrit a la main, en UTF-8 SANS BOM et sans un seul caractere accentue,
-- comme les 29 migrations qui precedent : Postgres refuse un BOM (erreur de
-- syntaxe en position 1). Toutes les instructions sont IF NOT EXISTS : la
-- migration est rejouable.
--
-- ---------------------------------------------------------------------------
-- LA REGLE QUI A DICTE CE SCHEMA
--
-- UNE ALERTE N'EMPECHE JAMAIS UN TITULAIRE D'ATTEINDRE SON ARGENT. Une fenetre
-- « urgente » impossible a fermer, ou une banniere « persistante » qui recouvre
-- la navigation, enferme le client hors de ses comptes — c'est le meme defaut
-- que toutes les portes a sens unique deja corrigees sur ce projet, sous une
-- autre forme.
--
-- « Persistante » veut dire « elle revient a chaque visite », JAMAIS « elle
-- bloque l'ecran ». C'est pour cela qu'on ne trouvera ici NI colonne
-- "persistent", NI colonne "blocking" : la persistance se DEDUIT du niveau
-- d'urgence (voir routes/alerts.ts). Un etat que le schema ne sait pas
-- representer est un etat qu'aucun ecran ne pourra produire par megarde, et
-- qu'aucun remaniement futur ne pourra ressusciter.
--
-- ---------------------------------------------------------------------------
-- "ClientAlert" — UNE LIGNE PAR ANNONCE, PAS UNE PAR CLIENT
--
-- "targetUserId" NULL  = diffusion a TOUS les titulaires. UNE seule ligne.
-- "targetUserId" pose  = alerte nominative, un seul titulaire.
--
-- C'est le point central du modele. Diffuser en creant une ligne par client
-- ferait ecrire 10 000 lignes a chaque annonce d'une banque de 10 000 clients,
-- et il faudrait ensuite toutes les mettre a jour pour desactiver l'annonce.
-- Ici, desactiver, c'est poser UNE date sur UNE ligne.
--
-- "level"          "NORMAL" (banniere refermable) ou "URGENT" (fenetre). TEXT et
--                  non type enum : un troisieme niveau n'exigerait alors aucune
--                  migration d'enum. zod reste seul juge a l'entree.
-- "endsAt"         Fin de validite, NULLABLE. Passee cette date, la lecture
--                  cesse de servir l'alerte sans qu'aucune tache planifiee
--                  n'ait a passer, et sans rien effacer. Une annonce de
--                  maintenance affichee trois mois plus tard decredibilise
--                  tout le reste.
-- "deactivatedAt"  NULL = active. Une DATE NULLABLE plutot qu'un booleen, comme
--                  "Message"."hiddenAt" et "User"."closedAt" : elle dit en plus
--                  QUAND, ce qu'un booleen perd. Rien n'est jamais supprime —
--                  une annonce faite a toute la clientele est une trace.
-- "createdByName"  Nom de l'auteur FIGE A L'ECRITURE, sur le patron de
--                  "Message"."senderName" : renommer un administrateur ne
--                  reecrit pas l'histoire des annonces deja faites, et
--                  supprimer son compte ne laisse pas une annonce anonyme.
-- "createdById" et "deactivatedById" sont des colonnes SIMPLES, sans cle
--                  etrangere vers "AdminUser" — meme choix que
--                  "User"."closedByAdminId". La trace faisant foi est
--                  "AuditLog" (ALERT_CREATE / ALERT_DEACTIVATE, actorId) ;
--                  ces colonnes ne sont qu'un raccourci d'affichage, et elles
--                  ne doivent pas empecher la suppression d'un compte
--                  administrateur.
--
-- ---------------------------------------------------------------------------
-- "ClientAlertDismissal" — LA FERMETURE EST UN FAIT SERVEUR, PAS UN COOKIE
--
-- Une fermeture qui ne vivrait que dans le navigateur reviendrait sur le
-- telephone, sur l'ordinateur du bureau, en navigation privee et apres le
-- premier nettoyage de cache : « facile a fermer » deviendrait « se rouvre sans
-- cesse », c'est-a-dire la version lente du meme enfermement que la fenetre non
-- fermable. La fermeture est donc enregistree PAR TITULAIRE ET PAR ALERTE, et
-- elle suit le client d'un appareil a l'autre.
--
-- UNE LIGNE PAR FERMETURE REELLE, ET SEULEMENT LA. C'est la seconde moitie de
-- l'economie : 10 000 titulaires, une annonce, 200 fermetures = 1 + 200 lignes.
-- L'absence de ligne est l'etat par defaut et ne s'ecrit nulle part.
--
-- L'INDEX UNIQUE (alertId, userId) rend la fermeture IDEMPOTENTE : deux clics,
-- deux onglets ou deux appareils n'ecrivent pas deux lignes, et la route n'a
-- aucune course a arbitrer (elle fait un upsert sur cette cle).
--
-- "dismissedAt" porte la DERNIERE fermeture, reecrite a chaque fois. Pour une
-- alerte urgente — dont la fermeture ne vaut que pour la visite en cours —
-- c'est ce qui fait qu'une refermeture repart pour une visite complete au lieu
-- de faire revenir la fenetre en boucle.
--
-- LES DEUX CLES ETRANGERES SONT EN ON DELETE CASCADE. Une trace de fermeture
-- sans alerte, ou sans titulaire, ne veut plus rien dire : elle n'aurait aucun
-- lecteur et empecherait la suppression d'une ligne "User" (meme regle que
-- "Notification"). "ClientAlert"."targetUserId" cascade pour la meme raison :
-- une alerte nominative sans destinataire n'est adressee a personne — surtout
-- pas a tout le monde, ce que NULL signifie ici.
-- ===========================================================================

CREATE TABLE IF NOT EXISTS "ClientAlert" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "level" TEXT NOT NULL DEFAULT 'NORMAL',
    "targetUserId" TEXT,
    "endsAt" TIMESTAMP(3),
    "deactivatedAt" TIMESTAMP(3),
    "deactivatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,
    "createdByName" TEXT,

    CONSTRAINT "ClientAlert_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ClientAlertDismissal" (
    "id" TEXT NOT NULL,
    "alertId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientAlertDismissal_pkey" PRIMARY KEY ("id")
);

-- Lecture cliente : « les alertes encore actives, plus recentes d'abord ».
CREATE INDEX IF NOT EXISTS "ClientAlert_deactivatedAt_createdAt_idx"
    ON "ClientAlert" ("deactivatedAt", "createdAt");
CREATE INDEX IF NOT EXISTS "ClientAlert_targetUserId_idx"
    ON "ClientAlert" ("targetUserId");

-- Idempotence de la fermeture (voir l'encadre ci-dessus).
CREATE UNIQUE INDEX IF NOT EXISTS "ClientAlertDismissal_alertId_userId_key"
    ON "ClientAlertDismissal" ("alertId", "userId");
CREATE INDEX IF NOT EXISTS "ClientAlertDismissal_userId_idx"
    ON "ClientAlertDismissal" ("userId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClientAlert_targetUserId_fkey') THEN
        ALTER TABLE "ClientAlert"
            ADD CONSTRAINT "ClientAlert_targetUserId_fkey"
            FOREIGN KEY ("targetUserId") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClientAlertDismissal_alertId_fkey') THEN
        ALTER TABLE "ClientAlertDismissal"
            ADD CONSTRAINT "ClientAlertDismissal_alertId_fkey"
            FOREIGN KEY ("alertId") REFERENCES "ClientAlert"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClientAlertDismissal_userId_fkey') THEN
        ALTER TABLE "ClientAlertDismissal"
            ADD CONSTRAINT "ClientAlertDismissal_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
