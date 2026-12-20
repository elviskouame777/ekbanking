-- PR A du multi-tenant : table Bank + AdminUser.bankId
--
-- Non destructif : toutes les colonnes ajoutées sont NULL ou avec défaut.
-- Les admins existants gardent bankId = NULL (admin « système » / historique).

CREATE TABLE "Bank" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "brandPrefix" TEXT NOT NULL DEFAULT '',
    "brandSuffix" TEXT NOT NULL DEFAULT '',
    "primaryColor" TEXT NOT NULL DEFAULT '#0F4C81',
    "secondaryColor" TEXT NOT NULL DEFAULT '#F5A623',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bank_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Bank_slug_key" ON "Bank"("slug");

ALTER TABLE "AdminUser" ADD COLUMN "suspendedAt" TIMESTAMP(3);
ALTER TABLE "AdminUser" ADD COLUMN "bankId" TEXT;

CREATE INDEX "AdminUser_bankId_idx" ON "AdminUser"("bankId");

ALTER TABLE "AdminUser" ADD CONSTRAINT "AdminUser_bankId_fkey"
    FOREIGN KEY ("bankId") REFERENCES "Bank"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
