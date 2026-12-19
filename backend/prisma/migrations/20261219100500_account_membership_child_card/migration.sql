-- Pack 10 — Compte joint, mandataire, carte enfant.
--
-- 1. AccountMembership : permet à N titulaires d'être attachés à un
--    compte dont ils ne sont pas Account.userId (le titulaire principal).
-- 2. Card.isChild + parentAccountId : identifie une carte « enfant »
--    pour laquelle les plafonds sont stricts et le parent est notifié.

-- Enum des rôles
CREATE TYPE "AccountMembershipRole" AS ENUM ('CO_OWNER', 'MANDATAIRE');

-- Table des memberships
CREATE TABLE "AccountMembership" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "AccountMembershipRole" NOT NULL,
    "canInitiateTransfers" BOOLEAN NOT NULL DEFAULT false,
    "addedByAdminId" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "AccountMembership_pkey" PRIMARY KEY ("id")
);

-- Contrainte : un seul membership par (compte, utilisateur)
CREATE UNIQUE INDEX "AccountMembership_accountId_userId_key" ON "AccountMembership"("accountId", "userId");
CREATE INDEX "AccountMembership_userId_idx" ON "AccountMembership"("userId");
CREATE INDEX "AccountMembership_accountId_idx" ON "AccountMembership"("accountId");

-- Clés étrangères avec CASCADE : si un compte est supprimé (jamais en
-- pratique, mais la contrainte est là), ses memberships le sont aussi.
ALTER TABLE "AccountMembership"
  ADD CONSTRAINT "AccountMembership_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AccountMembership"
  ADD CONSTRAINT "AccountMembership_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carte enfant
ALTER TABLE "Card" ADD COLUMN "isChild" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Card" ADD COLUMN "parentAccountId" TEXT;
