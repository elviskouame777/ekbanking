-- Pack 4 — Budget : catégories, règles d'auto-catégorisation, plafonds mensuels.
--
-- Trois nouvelles tables :
--   · Category       : les catégories personnelles du titulaire
--   · CategoryRule   : mot-clé → catégorie pour auto-classement des entrées
--   · MonthlyBudget  : plafond optionnel par catégorie et par mois (ou permanent)
--
-- Et une colonne sur LedgerEntry : categoryId (nullable, ON DELETE SET NULL).
--
-- Rétrocompatible : toutes les données existantes restent intactes. Les
-- catégories sont OPT-IN, le titulaire doit les créer avant qu'elles n'aient
-- un effet.

CREATE TABLE "Category" (
  "id"         TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "name"       VARCHAR(80) NOT NULL,
  "color"      VARCHAR(32) NOT NULL DEFAULT '#64748b',
  "icon"       VARCHAR(40),
  "kind"       VARCHAR(16) NOT NULL DEFAULT 'EXPENSE',
  "sortOrder"  INTEGER NOT NULL DEFAULT 0,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Category_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Category_userId_name_key" ON "Category"("userId", "name");
CREATE INDEX "Category_userId_idx" ON "Category"("userId");

ALTER TABLE "Category"
  ADD CONSTRAINT "Category_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CategoryRule" (
  "id"         TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "keyword"    VARCHAR(80) NOT NULL,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CategoryRule_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CategoryRule_userId_idx" ON "CategoryRule"("userId");
CREATE INDEX "CategoryRule_categoryId_idx" ON "CategoryRule"("categoryId");

ALTER TABLE "CategoryRule"
  ADD CONSTRAINT "CategoryRule_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CategoryRule"
  ADD CONSTRAINT "CategoryRule_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MonthlyBudget" (
  "id"         TEXT NOT NULL,
  "userId"     TEXT NOT NULL,
  "categoryId" TEXT NOT NULL,
  "capCents"   INTEGER NOT NULL,
  "month"      VARCHAR(7),
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MonthlyBudget_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MonthlyBudget_userId_categoryId_month_key" ON "MonthlyBudget"("userId", "categoryId", "month");
CREATE INDEX "MonthlyBudget_userId_idx" ON "MonthlyBudget"("userId");

ALTER TABLE "MonthlyBudget"
  ADD CONSTRAINT "MonthlyBudget_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MonthlyBudget"
  ADD CONSTRAINT "MonthlyBudget_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LedgerEntry" ADD COLUMN "categoryId" TEXT;
CREATE INDEX "LedgerEntry_categoryId_idx" ON "LedgerEntry"("categoryId");
ALTER TABLE "LedgerEntry"
  ADD CONSTRAINT "LedgerEntry_categoryId_fkey"
  FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
