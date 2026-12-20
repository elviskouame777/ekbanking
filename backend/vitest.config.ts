import { defineConfig } from "vitest/config";

// Config vitest pour OpenBanking.
//
// Choix délibérés :
//  - environment node : c'est un backend Fastify, aucun DOM.
//  - globals: false : chaque fichier importe explicitement describe, it,
//    expect depuis "vitest". Pas de magie globale, les erreurs d'import
//    deviennent visibles au typage.
//  - include cible test/unit/ UNIQUEMENT pour que la compilation de
//    production (tsc -p tsconfig.json, qui a include: src) ne les embarque
//    pas, et pour que les tests d'intégration (test/integration/, qui
//    exigent une DB Postgres) ne tournent pas avec les unitaires. Les
//    intégration se lancent via `npm run test:integration` et sa propre
//    config (vitest.integration.config.ts).
export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    include: ["test/unit/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
