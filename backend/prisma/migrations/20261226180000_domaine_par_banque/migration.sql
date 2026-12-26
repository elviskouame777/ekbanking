-- Chaque banque affiliée peut avoir son propre domaine (sinon : sous-domaine <slug>.<domaine principal>).
ALTER TABLE "Bank" ADD COLUMN "domain" TEXT;
CREATE UNIQUE INDEX "Bank_domain_key" ON "Bank"("domain");
