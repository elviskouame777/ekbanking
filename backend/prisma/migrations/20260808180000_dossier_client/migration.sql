-- Dossier client : pieces justificatives deposees par le titulaire
-- (carte d'identite, justificatif de domicile, etc.).
--
-- TABLE NEUVE : aucune ligne existante n'est touchee, aucune colonne n'est
-- ajoutee a une table peuplee, aucun verrou long. Les colonnes NOT NULL sont
-- donc sans danger ici — la contrainte ne s'applique qu'aux lignes a venir.
--
-- Tout est ecrit en IF NOT EXISTS / garde sur pg_constraint : la migration peut
-- etre rejouee sans erreur sur une base ou elle serait deja passee.
--
-- Le fichier lui-meme n'est PAS en base : seul son nom de stockage dans
-- PRIVATE_DIR (lib/storage.ts) est enregistre ici. Ce dossier n'est monte dans
-- aucun fastifyStatic — une piece d'identite ne doit jamais etre joignable par
-- une URL devinee.

CREATE TABLE IF NOT EXISTS "ClientDocument" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "storedName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedById" TEXT,
    "reviewNote" TEXT,
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "ClientDocument_pkey" PRIMARY KEY ("id")
);

-- UNE piece par type et par client : un nouveau depot REMPLACE le precedent.
CREATE UNIQUE INDEX IF NOT EXISTS "ClientDocument_userId_kind_key"
    ON "ClientDocument"("userId", "kind");

-- File d'examen de l'administration (« pieces en attente »).
CREATE INDEX IF NOT EXISTS "ClientDocument_status_idx"
    ON "ClientDocument"("status");

-- ON DELETE CASCADE : la suppression d'un client emporte ses lignes de dossier.
-- ATTENTION, cela ne supprime PAS les fichiers de PRIVATE_DIR : le balayage des
-- fichiers orphelins reste a ecrire (dette notee dans schema.prisma).
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClientDocument_userId_fkey') THEN
        ALTER TABLE "ClientDocument"
            ADD CONSTRAINT "ClientDocument_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id")
            ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- ON DELETE SET NULL : un administrateur supprime ne doit pas emporter avec lui
-- les pieces qu'il avait validees. La trace nominative reste dans AuditLog.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ClientDocument_reviewedById_fkey') THEN
        ALTER TABLE "ClientDocument"
            ADD CONSTRAINT "ClientDocument_reviewedById_fkey"
            FOREIGN KEY ("reviewedById") REFERENCES "AdminUser"("id")
            ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
