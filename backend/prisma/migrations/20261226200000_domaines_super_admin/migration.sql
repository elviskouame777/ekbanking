-- Domaines ajoutés par le super admin. L'attribution à une banque reste dans "Bank"."domain".
CREATE TABLE "Domain" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Domain_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Domain_host_key" ON "Domain"("host");

-- Les domaines déjà posés sur des banques apparaissent dans la liste.
INSERT INTO "Domain" ("id", "host")
SELECT gen_random_uuid()::text, "domain" FROM "Bank" WHERE "domain" IS NOT NULL;
