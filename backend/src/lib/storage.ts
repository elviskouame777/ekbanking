import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Emplacement des fichiers écrits par l'application (médias du site, justificatifs).
 *
 * ⚠️ Sur Render, le système de fichiers du conteneur est ÉPHÉMÈRE : tout ce qui est
 * écrit ailleurs que sur un disque persistant monté disparaît au prochain déploiement
 * ou redémarrage. On centralise donc la racine dans une variable d'environnement.
 *
 *   - en local  : STORAGE_DIR absent → dossiers du dépôt (ekbanking/uploads, ekbanking/private-uploads)
 *   - sur Render : STORAGE_DIR=/var/data (le point de montage du disque persistant)
 *
 * Toute nouvelle écriture de fichier DOIT passer par ces chemins, jamais par un
 * chemin calculé à la main depuis __dirname.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Racine du dépôt (ekbanking/), déduite de l'emplacement de CE fichier.
 *
 * ⚠️ Ne jamais remplacer par process.cwd() : le serveur peut être lancé depuis
 * n'importe quel dossier. Le calcul reste valable une fois compilé parce que
 * `src/lib/` et `dist/lib/` sont tous deux à deux niveaux sous `backend/` :
 *   backend/src/lib/storage.ts  → ../../.. → ekbanking/
 *   backend/dist/lib/storage.js → ../../.. → ekbanking/
 * Toute modification de `outDir` (tsconfig.json) casse cette égalité.
 */
export const CODE_ROOT = path.resolve(__dirname, "../../..");

/** Fichiers livrés avec le code (shared/img, frontends statiques). Jamais un disque. */
export const SHARED_DIR = path.join(CODE_ROOT, "shared");

export const STORAGE_ROOT = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : CODE_ROOT;

/** Médias du site téléversés par l'admin (logos, images) — servis publiquement. */
export const UPLOADS_DIR = path.join(STORAGE_ROOT, "uploads");

/** Justificatifs des clients — JAMAIS servis en statique. */
export const PRIVATE_DIR = path.join(STORAGE_ROOT, "private-uploads");
