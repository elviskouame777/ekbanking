-- CreateEnum
CREATE TYPE "TransferRequirement" AS ENUM ('NONE', 'CODE', 'DOCUMENT');

-- CreateEnum
CREATE TYPE "BeneficiaryStatus" AS ENUM ('COOLDOWN', 'ACTIVE', 'BLOCKED');

-- AlterEnum
ALTER TYPE "TransferStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "Account" ADD COLUMN     "iban" TEXT;

-- AlterTable
ALTER TABLE "Card" DROP COLUMN "cardNumberHash",
DROP COLUMN "cvvHash",
ADD COLUMN     "cvvEncrypted" TEXT,
ADD COLUMN     "holderName" TEXT,
ADD COLUMN     "panEncrypted" TEXT;

-- NOTE : les colonnes "defaultCurrency" et "ibanCountry" de "SiteSetting" étaient
-- ajoutées ici, alors que la table n'est créée que par la migration
-- 20260806130239_site_config. L'historique n'était donc pas rejouable sur une base
-- vierge (échec 42P01 « la relation SiteSetting n'existe pas »). Les deux colonnes
-- sont désormais déclarées directement dans le CREATE TABLE de cette migration-là.

-- AlterTable
ALTER TABLE "Transfer" ADD COLUMN     "beneficiaryId" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "codeRequestedAt" TIMESTAMP(3),
ADD COLUMN     "codeSubmitted" TEXT,
ADD COLUMN     "codeSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "codeVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "documentMimeType" TEXT,
ADD COLUMN     "documentOriginalName" TEXT,
ADD COLUMN     "documentPath" TEXT,
ADD COLUMN     "documentRequestedAt" TIMESTAMP(3),
ADD COLUMN     "documentUploadedAt" TIMESTAMP(3),
ADD COLUMN     "documentVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "progress" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN     "requirement" "TransferRequirement" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "validationCode" TEXT;

-- CreateTable
CREATE TABLE "Beneficiary" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "kind" "TransferKind" NOT NULL,
    "accountNumber" TEXT,
    "iban" TEXT,
    "bankName" TEXT,
    "status" "BeneficiaryStatus" NOT NULL DEFAULT 'COOLDOWN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usableAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "approvedById" TEXT,

    CONSTRAINT "Beneficiary_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Beneficiary_userId_status_idx" ON "Beneficiary"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Account_iban_key" ON "Account"("iban");

-- CreateIndex
CREATE INDEX "Account_iban_idx" ON "Account"("iban");

-- CreateIndex
CREATE INDEX "Transfer_beneficiaryId_idx" ON "Transfer"("beneficiaryId");

-- AddForeignKey
ALTER TABLE "Beneficiary" ADD CONSTRAINT "Beneficiary_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Beneficiary" ADD CONSTRAINT "Beneficiary_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transfer" ADD CONSTRAINT "Transfer_beneficiaryId_fkey" FOREIGN KEY ("beneficiaryId") REFERENCES "Beneficiary"("id") ON DELETE SET NULL ON UPDATE CASCADE;

