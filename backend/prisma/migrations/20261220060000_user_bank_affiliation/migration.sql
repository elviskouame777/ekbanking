-- PR B du multi-tenant : User.bankId pour filtrer les clients par banque.
--
-- Non destructif : ADD COLUMN nullable sur table peuplée, aucun défaut.
-- Les clients existants gardent bankId = NULL ; ils ne sont filtrés par
-- aucun admin affilié tant qu'un SUPERADMIN ne les a pas rattachés.

ALTER TABLE "User" ADD COLUMN "bankId" TEXT;

CREATE INDEX "User_bankId_idx" ON "User"("bankId");

ALTER TABLE "User" ADD CONSTRAINT "User_bankId_fkey"
    FOREIGN KEY ("bankId") REFERENCES "Bank"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
