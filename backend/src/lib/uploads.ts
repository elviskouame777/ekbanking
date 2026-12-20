import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { UPLOADS_DIR } from "./storage.js";

export { UPLOADS_DIR };

/** Types acceptés. Le SVG est autorisé (logos) mais servi sous CSP stricte — voir server.ts. */
const ALLOWED = new Map<string, string>([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/svg+xml", ".svg"],
  ["image/gif", ".gif"],
]);

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export class UploadError extends Error {}

export async function ensureUploadsDir() {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
}

/// Plage des diacritiques combinants, écrite en échappements pour rester lisible.
const COMBINING_MARKS = new RegExp("[\\u0300-\\u036f]", "g");

function slugify(name: string) {
  return (
    name
      .normalize("NFD")
      .replace(COMBINING_MARKS, "")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 40) || "image"
  );
}

/**
 * Écrit un fichier téléversé sur disque sous un nom généré (jamais le nom fourni
 * par le client : évite toute traversée de chemin) et renvoie son URL publique.
 */
export async function storeUpload(
  originalName: string,
  mimeType: string,
  buffer: Buffer
): Promise<{ url: string; filename: string; sizeBytes: number }> {
  const ext = ALLOWED.get(mimeType);
  if (!ext) {
    throw new UploadError(
      `Format non accepté (${mimeType}). Formats autorisés : PNG, JPEG, WebP, GIF, SVG.`
    );
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new UploadError(`Fichier trop volumineux (max ${MAX_UPLOAD_BYTES / 1024 / 1024} Mo).`);
  }
  if (buffer.length === 0) throw new UploadError("Fichier vide.");

  await ensureUploadsDir();
  const base = slugify(path.parse(originalName).name);
  const filename = `${base}-${crypto.randomBytes(6).toString("hex")}${ext}`;
  await fs.writeFile(path.join(UPLOADS_DIR, filename), buffer);

  return { url: `/uploads/${filename}`, filename, sizeBytes: buffer.length };
}

/** Supprime le fichier d'un média. Silencieux s'il a déjà disparu du disque. */
export async function deleteUploadFile(url: string) {
  const filename = path.basename(url);
  // Refuse tout ce qui ne ressemble pas à un fichier de notre dossier d'upload.
  if (!url.startsWith("/uploads/") || filename !== url.slice("/uploads/".length)) return;
  await fs.rm(path.join(UPLOADS_DIR, filename), { force: true });
}
