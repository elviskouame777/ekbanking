import { defineConfig } from "vitest/config";

// Config vitest pour EKBANKING.
//
// Choix délibérés :
//  - environment node : c'est un backend Fastify, aucun DOM.
//  - globals: false : chaque fichier importe explicitement describe, it,
//    expect depuis "vitest". Pas de magie globale, les erreurs d'import
//    deviennent visibles au typage.
//  - include cible uniquement le dossier test/ (tests hors de src/) pour
//    que la compilation de production (tsc -p tsconfig.json, qui a
//    include: src) ne les embarque pas.
//  - Pas de setupFiles : les tests actuels sont tous des tests unitaires
//    de fonctions pures, sans DB ni serveur. Dès qu'on ajoutera des tests
//    d'intégration (Fastify + Prisma), on introduira un test/setup.ts qui
//    bootstrappe une DB de test et la tronque entre chaque cas — mais pas
//    avant d'en avoir besoin.
export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    include: ["test/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
