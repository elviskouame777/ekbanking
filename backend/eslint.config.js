// @ts-check
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

/**
 * Config ESLint flat (ESLint 9+).
 *
 * POURQUOI MINIMALE
 *
 *   Le codebase a plusieurs milliers de lignes écrites avant que cette CI
 *   existe. Un preset strict (recommendedTypeChecked) sortirait 300+ erreurs
 *   d'un coup — majoritairement sur du code qui fonctionne — et dissuaderait
 *   d'activer l'outil. On pose ici le MINIMUM qui attrape de vrais bugs :
 *   variables non utilisées, imports inutilisés, `let` qui pourraient être
 *   `const`. Pas de règles stylistiques : Prettier s'en charge.
 *
 *   Durcir progressivement est plus réaliste qu'activer tout d'un coup : on
 *   peut ajouter une règle, corriger le peu qui tombe, commit, règle
 *   suivante.
 *
 * NO-UNUSED-VARS AVEC PRÉFIXE _
 *
 *   Pattern Node/TS standard : un paramètre nommé `_x` ou `_` est
 *   explicitement « reçu mais pas utilisé » (signatures de callback, hooks
 *   Fastify qui reçoivent reply mais n'en servent pas). ignoreRestSiblings
 *   évite de hurler sur le pattern `const { pwd, ...reste } = user`.
 */

export default tseslint.config(
  {
    // On exclut tout ce qu'on ne veut jamais lint : build, deps, migrations
    // SQL de Prisma, et les suites .test.ts (vitest pose ses globaux via
    // `globals: false` de toute façon).
    ignores: [
      "dist/**",
      "node_modules/**",
      "prisma/migrations/**",
      "coverage/**",
      "*.config.js",
      "*.config.mjs",
      "scripts/**",
    ],
  },

  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  // Désactive les règles ESLint qui entrent en conflit avec Prettier.
  // DOIT être en DERNIER.
  eslintConfigPrettier,

  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // `any` est utilisé dans le codebase existant pour contourner des
      // types Prisma génériques et des stubs Fastify. Trop de bruit à
      // activer d'un coup. On repasse à `warn` plus tard.
      "@typescript-eslint/no-explicit-any": "off",
      // Autoriser les // eslint-disable commentés : tant qu'il n'y en a pas
      // d'inutiles, inutile de hurler.
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-expect-error": "allow-with-description", "ts-ignore": true },
      ],
      // require/exports historiques dans quelques scripts — on ne les lint pas
      // (déjà exclus), mais la règle reste au cas où.
      "@typescript-eslint/no-require-imports": "warn",
    },
  }
);
