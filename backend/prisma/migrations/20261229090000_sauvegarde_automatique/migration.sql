CREATE TABLE "BackupSetting" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "dropboxAppKey" TEXT,
    "dropboxRefreshTokenEncrypted" TEXT,
    "dropboxAccount" TEXT,
    "recoveryCodeEncrypted" TEXT,
    "autoEnabled" BOOLEAN NOT NULL DEFAULT false,
    "intervalHours" INTEGER NOT NULL DEFAULT 24,
    "lastAttemptAt" TIMESTAMP(3),
    "lastSuccessAt" TIMESTAMP(3),
    "lastFileName" TEXT,
    "lastSizeBytes" INTEGER,
    "lastError" TEXT,

    CONSTRAINT "BackupSetting_pkey" PRIMARY KEY ("id")
);
