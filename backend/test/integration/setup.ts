import { beforeAll, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";

/**
 * Setup des tests d'intégration.
 *
 * STRATÉGIE DE RESET
 *
 *   Avant CHAQUE fichier, on tronque toutes les tables applicatives et
 *   on redémarre les séquences d'auto-increment. Les migrations restent
 *   intactes — c'est à l'étape de CI (ou à la main en local) de les
 *   avoir déjà jouées via `npx prisma migrate deploy`.
 *
 *   TRUNCATE ... CASCADE plutôt que DELETE :
 *     · bien plus rapide
 *     · remet les séquences à 1 avec RESTART IDENTITY
 *     · propage aux tables qui référencent via ON DELETE CASCADE sans
 *       avoir à connaître l'ordre des dépendances
 *
 *   On exclut `_prisma_migrations` — c'est l'historique des migrations,
 *   la purger forcerait prisma à tout rejouer.
 *
 * POURQUOI singleFork + beforeEach PAR FICHIER
 *
 *   vitest.integration.config.ts force un seul fork : tous les fichiers
 *   partagent la même DB. Si deux fichiers tournaient en parallèle,
 *   chacun tronquerait pendant que l'autre insère — résultat : des
 *   failures intermittentes impossibles à reproduire. Avec singleFork
 *   + truncate avant chaque test, chaque cas démarre d'une DB vide,
 *   déterministe.
 */

const prisma = new PrismaClient();

async function truncateToutesLesTables(): Promise<void> {
  /* Liste des tables à partir du schema introspecté. L'IDE regenère
     cette requête via `\dt` si nécessaire. En CI l'ordre importe peu
     grâce à CASCADE. */
  const resultat = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT LIKE '_prisma%'
  `;
  const tables = resultat.map((r) => `"public"."${r.tablename}"`).join(", ");
  if (tables.length === 0) return;
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
}

beforeAll(async () => {
  await prisma.$connect();
  await truncateToutesLesTables();
});

beforeEach(async () => {
  await truncateToutesLesTables();
});

afterAll(async () => {
  await prisma.$disconnect();
});

/** Exporté pour que les tests réutilisent le MÊME pool que le setup. */
export { prisma };
