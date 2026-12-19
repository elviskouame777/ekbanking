-- Pack 11 — Parrainage.
--
-- 3 colonnes ajoutées à User : code à partager, id du parrain qui a
-- recruté l'utilisateur, et timestamp de prime versée (idempotence :
-- le ticker qui débloque la prime ne peut la verser deux fois).

ALTER TABLE "User" ADD COLUMN "referralCode" VARCHAR(8);
ALTER TABLE "User" ADD COLUMN "referredByUserId" TEXT;
ALTER TABLE "User" ADD COLUMN "referralBonusAt" TIMESTAMP(3);

-- Contrainte unique sur le code (deux titulaires ne peuvent pas partager
-- le même code). Index NULLS DISTINCT (comportement par défaut sur
-- Postgres 15+) : plusieurs utilisateurs peuvent avoir referralCode=NULL.
CREATE UNIQUE INDEX "User_referralCode_key" ON "User"("referralCode");

-- Index secondaire pour la requête « quels filleuls ai-je ? »
CREATE INDEX "User_referredByUserId_idx" ON "User"("referredByUserId");
