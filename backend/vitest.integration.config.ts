import { defineConfig } from "vitest/config";

/**
 * Config vitest d'INTÉGRATION — tourne contre une vraie base Postgres.
 *
 * POURQUOI UNE CONFIG SÉPARÉE
 *
 *   Les tests unitaires (vitest.config.ts) sont purs, sans DB, et
 *   tournent en ~300 ms sur chaque PR. Une suite d'intégration qui
 *   touche Postgres :
 *     · met ~5 s au setup (pool Prisma + truncate)
 *     · exige qu'une DB tourne (service en CI, ou poste de dev équipé)
 *     · peut dépayser le dev qui lance `npm test` sans DB locale
 *
 *   On garde donc les deux suites DISTINCTES :
 *     · npm test               → vitest.config.ts   (unitaire, toujours)
 *     · npm run test:integration → cette config     (intégration, DB requise)
 *
 * SINGLE-FORK
 *
 *   Toutes les suites écrivent dans la MÊME DB et se tronquent au début
 *   de chaque fichier. Pool par worker = conflits de transactions +
 *   violations de contrainte unique sur les seeds parallèles. On force
 *   donc un seul fork, qui tronque proprement entre fichiers.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    include: ["test/integration/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    setupFiles: ["test/integration/setup.ts"],
  },
});
