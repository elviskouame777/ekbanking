-- Chaque banque choisit son thème et peut avoir son propre logo (NULL : logo généré à ses couleurs).
ALTER TABLE "Bank" ADD COLUMN "themePreset" TEXT NOT NULL DEFAULT 'defaut',
  ADD COLUMN "logoUrl" TEXT;
