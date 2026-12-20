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
 * SINGLE-FORK + FILE PARALLELISM OFF
 *
 *   Toutes les suites écrivent dans la MÊME DB et se tronquent avant
 *   chaque test. Deux fichiers qui tournent en parallèle entrelacent
 *   leur `beforeEach` et leurs insertions → un test « DB vide » peut
 *   compter les lignes d'un autre fichier. On force donc :
 *     · un seul fork (pas de pool par worker)
 *     · fileParallelism: false (fichiers un à un, dans le même fork)
 *   Résultat : chaque test voit une DB déterministe.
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
    fileParallelism: false,
    setupFiles: ["test/integration/setup.ts"],
  },
});
