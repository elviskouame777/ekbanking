import crypto from "node:crypto";
import { env } from "./env.js";

/**
 * Chiffrement réversible des données de carte (numéro complet, CVV).
 *
 * Pourquoi réversible et pas une empreinte : le titulaire doit pouvoir consulter
 * sa carte depuis son espace client. Une empreinte bcrypt ne se relit pas.
 *
 * AES-256-GCM : confidentialité + authenticité (toute altération du chiffré est
 * détectée à la lecture). Format stocké : v1.<iv>.<tag>.<chiffré>, en base64url.
 */

const VERSION = "v1";
const ALGO = "aes-256-gcm";
const IV_BYTES = 12; // taille recommandée pour GCM

let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = env.cardEncryptionKey;
  // La clé doit faire 32 octets. On accepte l'hexadécimal (64 caractères),
  // sinon on dérive une clé de 32 octets par SHA-256 de la valeur fournie.
  const buf = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, "hex")
    : crypto.createHash("sha256").update(raw, "utf8").digest();
  cachedKey = buf;
  return buf;
}

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    enc.toString("base64url"),
  ].join(".");
}

/** Renvoie null si la valeur est absente, malformée, ou si l'authenticité échoue. */
export function decryptSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const parts = stored.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  try {
    const iv = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const data = Buffer.from(parts[3]!, "base64url");
    const decipher = crypto.createDecipheriv(ALGO, key(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Masque un numéro de carte pour l'affichage : 9931 •••• •••• 5946. */
export function maskPan(pan: string): string {
  const digits = pan.replace(/\D/g, "");
  if (digits.length < 8) return "•".repeat(Math.max(digits.length, 4));
  return `${digits.slice(0, 4)} •••• •••• ${digits.slice(-4)}`;
}

/** Regroupe un numéro par blocs de 4 pour l'affichage en clair au titulaire. */
export function groupPan(pan: string): string {
  return pan
    .replace(/\D/g, "")
    .replace(/(.{4})/g, "$1 ")
    .trim();
}
