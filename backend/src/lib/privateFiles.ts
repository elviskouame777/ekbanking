import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { PRIVATE_DIR } from "./storage.js";

/**
 * Stockage des justificatifs de virement.
 *
 * ⚠️ Ces fichiers sont des pièces personnelles (bulletin de salaire, facture,
 * pièce d'identité…). Ils NE DOIVENT PAS atterrir dans `uploads/`, qui est servi
 * publiquement : n'importe qui devinant une URL pourrait les lire. Ils vivent
 * donc dans un dossier privé, jamais monté en statique, et ne sont accessibles
 * que par une route qui vérifie l'identité du demandeur.
 */

export { PRIVATE_DIR };

const ALLOWED = new Map<string, string>([
  ["application/pdf", ".pdf"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
]);

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 Mo, comme spécifié

export class PrivateFileError extends Error {}

export async function ensurePrivateDir() {
  await fs.mkdir(PRIVATE_DIR, { recursive: true });
}

/**
 * Écrit un justificatif et renvoie son nom de stockage.
 * Le nom fourni par le client n'est jamais réutilisé sur le disque.
 */
export async function storePrivateDocument(
  mimeType: string,
  buffer: Buffer
): Promise<{ storedName: string; sizeBytes: number }> {
  const ext = ALLOWED.get(mimeType);
  if (!ext) {
    throw new PrivateFileError("Format non accepté. Formats autorisés : PDF, JPG, PNG.");
  }
  if (buffer.length === 0) throw new PrivateFileError("Fichier vide.");
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    throw new PrivateFileError(
      `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).`
    );
  }

  await ensurePrivateDir();
  const storedName = `${crypto.randomBytes(16).toString("hex")}${ext}`;
  await fs.writeFile(path.join(PRIVATE_DIR, storedName), buffer);
  return { storedName, sizeBytes: buffer.length };
}

/** Vérifie qu'un nom de stockage ne peut pas sortir du dossier privé. */
function assertSafeName(storedName: string) {
  if (!/^[a-f0-9]{32}\.(pdf|jpg|png)$/.test(storedName)) {
    throw new PrivateFileError("Référence de fichier invalide.");
  }
}

export async function readPrivateDocument(storedName: string): Promise<Buffer> {
  assertSafeName(storedName);
  return fs.readFile(path.join(PRIVATE_DIR, storedName));
}

export async function deletePrivateDocument(storedName: string | null | undefined) {
  if (!storedName) return;
  try {
    assertSafeName(storedName);
  } catch {
    return;
  }
  await fs.rm(path.join(PRIVATE_DIR, storedName), { force: true });
}
