-- AlterTable
ALTER TABLE "SiteSetting" ADD COLUMN     "telegramBotTokenEncrypted" TEXT,
ADD COLUMN     "telegramChatId" TEXT,
ADD COLUMN     "telegramEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "telegramEvents" JSONB;

