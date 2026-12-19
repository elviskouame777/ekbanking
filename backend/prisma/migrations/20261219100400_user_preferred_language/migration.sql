-- Pack 7 — i18n : préférence de langue par titulaire.
--
-- Codes ISO 639-1 sur 2 caractères (fr, en, de, ar, es, el), parfois 5 avec
-- la variante régionale (pt-BR, zh-Hans) si on en ajoute plus tard. Nullable
-- pour rétrocompatibilité : les titulaires existants conservent la langue
-- par défaut du site tant qu'ils n'ont rien choisi.

ALTER TABLE "User" ADD COLUMN "preferredLanguage" VARCHAR(5);
