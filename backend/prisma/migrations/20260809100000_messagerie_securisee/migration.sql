-- Messagerie securisee : le titulaire ecrit a son conseiller, la banque repond.
--
-- DEUX TABLES NEUVES, aucune colonne ajoutee a une table peuplee, aucun verrou
-- long, aucune reecriture de ligne existante. Les colonnes NOT NULL sont donc
-- sans danger ici : la contrainte ne s'applique qu'aux lignes a venir.
--
-- Tout est ecrit en IF NOT EXISTS / garde sur pg_constraint : la migration peut
-- etre rejouee sans erreur sur une base ou elle serait deja passee.
--
-- Fichier ecrit a la main, en UTF-8 SANS BOM et sans caractere accentue :
-- Postgres refuse un BOM (erreur de syntaxe en position 1) et cette migration
-- doit passer telle quelle par « prisma migrate deploy ».

-- ---------------------------------------------------------------------------
-- Conversation : UNE par titulaire. Le @unique sur "userId" n'est pas un
-- confort, c'est la regle d'acces : le client n'a jamais d'identifiant de fil a
-- fournir, son fil se deduit du porteur du jeton. C'est aussi cette contrainte
-- qui arbitre la course de deux requetes simultanees creant le meme fil.
--
-- Les colonnes denormalisees (lastMessageAt, lastSeq, lastSenderType,
-- lastPreview, unreadForClient, unreadForAdmin) sont ecrites dans la MEME
-- transaction que le message qui les change. Elles evitent une requete par
-- conversation dans la corbeille du back-office et un balayage de la table des
-- messages a chaque releve de la pastille.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "Conversation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "lastSenderType" TEXT,
    "lastPreview" TEXT,
    "unreadForClient" INTEGER NOT NULL DEFAULT 0,
    "unreadForAdmin" INTEGER NOT NULL DEFAULT 0,
    "clientLastReadAt" TIMESTAMP(3),
    "adminLastReadAt" TIMESTAMP(3),

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "Conversation_userId_key"
    ON "Conversation"("userId");

-- Corbeille du back-office : filtre sur l'etat, tri sur la date.
CREATE INDEX IF NOT EXISTS "Conversation_status_lastMessageAt_idx"
    ON "Conversation"("status", "lastMessageAt");

-- « Tout, du plus recent au plus ancien », sans filtre d'etat.
CREATE INDEX IF NOT EXISTS "Conversation_lastMessageAt_idx"
    ON "Conversation"("lastMessageAt");

-- ---------------------------------------------------------------------------
-- Message : une ligne = un message, immuable sauf "readAt".
--
-- "seq" est le numero d'ordre DANS le fil (1, 2, 3...). C'est le curseur du
-- sondage : « donne-moi ce qui suit le seq 12 ». Un horodatage ne conviendrait
-- pas — deux messages ecrits dans la meme milliseconde seraient departages par
-- rien, et « createdAt > x » en sauterait un definitivement.
--
-- "body" est du TEXTE BRUT ecrit par un utilisateur et relu par un
-- administrateur : jamais interprete, jamais insere par innerHTML.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "Message" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "senderType" TEXT NOT NULL,
    "senderAdminId" TEXT,
    "senderName" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- Le numero d'ordre est unique DANS le fil. C'est ce qui rend impossible deux
-- messages de meme rang si deux envois se croisaient, et c'est l'index que
-- prend le sondage (conversationId + seq > curseur).
CREATE UNIQUE INDEX IF NOT EXISTS "Message_conversationId_seq_key"
    ON "Message"("conversationId", "seq");

CREATE INDEX IF NOT EXISTS "Message_conversationId_createdAt_idx"
    ON "Message"("conversationId", "createdAt");

-- ON DELETE CASCADE : la suppression d'un client emporte son fil.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Conversation_userId_fkey') THEN
        ALTER TABLE "Conversation"
            ADD CONSTRAINT "Conversation_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- ON DELETE CASCADE : supprimer le fil emporte ses messages.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Message_conversationId_fkey') THEN
        ALTER TABLE "Message"
            ADD CONSTRAINT "Message_conversationId_fkey"
            FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- ON DELETE SET NULL : un administrateur supprime ne doit pas emporter avec lui
-- ce que la banque a ecrit a un client. Le NOM de l'auteur reste de toute facon
-- fige dans "senderName", precisement pour que le client continue de lire
-- « Reponse de Marie Dupont » et non « Reponse de (supprime) ».
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Message_senderAdminId_fkey') THEN
        ALTER TABLE "Message"
            ADD CONSTRAINT "Message_senderAdminId_fkey"
            FOREIGN KEY ("senderAdminId") REFERENCES "AdminUser"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
