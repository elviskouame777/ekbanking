-- CreateTable
CREATE TABLE "SiteSetting" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "brandPrefix" TEXT NOT NULL DEFAULT 'EK',
    "brandSuffix" TEXT NOT NULL DEFAULT 'BANKING',
    "tagline" TEXT NOT NULL DEFAULT 'La banque en ligne à validation manuelle',
    "logoUrl" TEXT,
    "cardLogoUrl" TEXT,
    -- Déplacées depuis 20260806110016 : elles y étaient ajoutées avant que cette
    -- table n'existe, ce qui rendait l'historique injouable sur une base vierge.
    -- La migration 20260806130743 bascule ensuite le défaut de devise à 'EUR'.
    "defaultCurrency" TEXT NOT NULL DEFAULT 'XOF',
    "ibanCountry" TEXT NOT NULL DEFAULT 'FR',
    "faviconUrl" TEXT,
    "heroTitle" TEXT NOT NULL DEFAULT 'Une banque simple, où chaque opération est vérifiée par une personne réelle.',
    "heroSubtitle" TEXT NOT NULL DEFAULT 'Comptes, virements et cartes virtuelles avec une validation manuelle systématique — rien ne bouge sans un contrôle humain.',
    "footerText" TEXT NOT NULL DEFAULT 'Plateforme de gestion de comptes à validation manuelle.',
    "legalNotice" TEXT NOT NULL DEFAULT 'Cette plateforme n''est pas connectée aux réseaux bancaires réels (pas de SWIFT, pas d''émission de carte Visa/Mastercard). Toute demande d''inscription, de virement ou de carte est examinée et validée par un administrateur.',
    "contactEmail" TEXT,
    "contactPhone" TEXT,
    "contactAddress" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT,

    CONSTRAINT "SiteSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HeroSlide" (
    "id" TEXT NOT NULL,
    "imageUrl" TEXT,
    "eyebrow" TEXT,
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "ctaLabel" TEXT,
    "ctaHref" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "HeroSlide_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SiteImage" (
    "id" TEXT NOT NULL,
    "section" TEXT NOT NULL DEFAULT 'gallery',
    "imageUrl" TEXT NOT NULL,
    "alt" TEXT NOT NULL DEFAULT '',
    "caption" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "SiteImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaAsset" (
    "id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uploadedById" TEXT,

    CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HeroSlide_active_position_idx" ON "HeroSlide"("active", "position");

-- CreateIndex
CREATE INDEX "SiteImage_section_active_position_idx" ON "SiteImage"("section", "active", "position");

-- CreateIndex
CREATE UNIQUE INDEX "MediaAsset_url_key" ON "MediaAsset"("url");

-- CreateIndex
CREATE INDEX "MediaAsset_uploadedAt_idx" ON "MediaAsset"("uploadedAt");

-- AddForeignKey
ALTER TABLE "SiteSetting" ADD CONSTRAINT "SiteSetting_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaAsset" ADD CONSTRAINT "MediaAsset_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;
