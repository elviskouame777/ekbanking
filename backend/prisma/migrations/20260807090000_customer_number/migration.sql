-- ─────────────────────────────────────────────────────────────────────────────
-- NUMÉRO CLIENT À 10 CHIFFRES — NOUVEL IDENTIFIANT DE CONNEXION
--
-- L'email cesse d'être un identifiant de connexion : il est la moitié publique
-- du couple, il fuit ailleurs, et il désigne le même titulaire chez tous les
-- autres services. Le numéro client, lui, n'existe que chez cette banque.
--
-- La colonne est NULLABLE : la table "User" est peuplée en production, et une
-- colonne NOT NULL sans défaut ferait échouer `prisma migrate deploy` au
-- déploiement. C'est le BACKFILL ci-dessous — dans la même migration, donc dans
-- la même transaction — qui garantit qu'aucune ligne ne reste à null. Une ligne
-- sans numéro serait un client qui ne peut PLUS se connecter du tout.
-- ─────────────────────────────────────────────────────────────────────────────

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "customerNumber" TEXT;

-- CreateIndex
-- Unique : deux titulaires ne peuvent pas porter le même numéro. C'est aussi
-- l'index qu'emprunte la recherche à la connexion — inutile d'en poser un second.
-- Postgres tolère autant de NULL que voulu dans un index unique : la colonne peut
-- donc être créée vide, le temps que le backfill qui suit la remplisse.
CREATE UNIQUE INDEX "User_customerNumber_key" ON "User"("customerNumber");

-- ─────────────────────────────────────────────────────────────────────────────
-- REPRISE DE L'EXISTANT — LA PARTIE QUI EMPÊCHE D'ENFERMER DE VRAIS CLIENTS
-- DEHORS.
--
-- Les dossiers déjà ouverts n'ont évidemment pas de numéro : sans cette boucle,
-- toute la clientèle actuelle perdrait l'accès à son espace au prochain
-- déploiement, sans aucun recours (l'email ne se connecte plus, et aucun serveur
-- SMTP n'est branché pour leur transmettre quoi que ce soit).
--
-- Forme du numéro, identique à celle de generateCustomerNumber() côté code :
-- exactement 10 chiffres, le premier n'étant jamais 0 — un identifiant commençant
-- par 0 se fait tronquer par le moindre tableur ou champ « numérique », et le
-- client se retrouve avec un numéro faux qu'il ne comprend pas.
--
-- Aléa : gen_random_uuid() (UUID v4, tiré du générateur fort de Postgres), et non
-- random(), dont la graine est prévisible. On en garde 60 bits, ramenés dans
-- [1000000000, 9999999999] — le biais du modulo est négligeable (2^60 / 9·10^9)
-- et sans conséquence : ce numéro est un identifiant, pas un secret.
--
-- La collision est traitée, pas espérée : jusqu'à 200 tirages par ligne, puis
-- exception — mieux vaut une migration qui refuse de s'appliquer qu'une clientèle
-- à moitié numérotée.
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  ligne    RECORD;
  candidat TEXT;
  essais   INT;
BEGIN
  FOR ligne IN SELECT "id" FROM "User" WHERE "customerNumber" IS NULL LOOP
    essais := 0;
    LOOP
      candidat := (
        (('x' || substr(md5(gen_random_uuid()::text), 1, 15))::bit(60)::bigint % 9000000000)
        + 1000000000
      )::text;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "User" WHERE "customerNumber" = candidat);
      essais := essais + 1;
      IF essais > 200 THEN
        RAISE EXCEPTION 'Numéro client unique introuvable pour le dossier %', ligne."id";
      END IF;
    END LOOP;
    UPDATE "User" SET "customerNumber" = candidat WHERE "id" = ligne."id";
  END LOOP;
END $$;

-- Filet de sécurité : la migration échoue plutôt que de laisser passer une ligne
-- sans numéro. Rappel : la transaction est annulée, la colonne n'existera pas.
DO $$
DECLARE
  restants INT;
BEGIN
  SELECT count(*) INTO restants FROM "User" WHERE "customerNumber" IS NULL;
  IF restants > 0 THEN
    RAISE EXCEPTION '% dossier(s) sans numéro client : migration annulée', restants;
  END IF;
END $$;
