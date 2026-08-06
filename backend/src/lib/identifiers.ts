import crypto from "node:crypto";
import { prisma } from "./prisma.js";

function randomDigits(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += crypto.randomInt(0, 10).toString();
  return out;
}

/** Préfixe de repli si le réglage est absent, vide ou illisible. */
export const DEFAULT_ACCOUNT_PREFIX = "EK";

/**
 * Normalise un préfixe de numéro de compte : majuscules, lettres A-Z uniquement,
 * 2 à 6 caractères. Toute valeur hors format retombe sur « EK » — un numéro de
 * compte ne doit jamais dépendre d'un réglage mal saisi.
 */
export function normalizeAccountPrefix(raw?: string | null): string {
  const lettres = (raw ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  if (lettres.length < 2 || lettres.length > 6) return DEFAULT_ACCOUNT_PREFIX;
  return lettres;
}

/**
 * Numéro de compte interne EKBANKING — pas une IBAN, pas de compat SWIFT.
 *
 * Le préfixe vient des réglages (SiteSetting.accountPrefix) et ne vaut que pour
 * les comptes créés ENSUITE : l'existant n'est jamais renuméroté, les bénéficiaires
 * enregistrés et les notes du registre citent les anciens numéros.
 */
export async function generateAccountNumber(): Promise<string> {
  let prefix = DEFAULT_ACCOUNT_PREFIX;
  try {
    const setting = await prisma.siteSetting.findUnique({
      where: { id: "singleton" },
      select: { accountPrefix: true },
    });
    prefix = normalizeAccountPrefix(setting?.accountPrefix);
  } catch {
    /* Réglages illisibles : on ouvre quand même le compte, avec le préfixe de repli. */
  }

  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = `${prefix}${randomDigits(10)}`;
    const exists = await prisma.account.findUnique({ where: { accountNumber: candidate } });
    if (!exists) return candidate;
  }
  throw new Error("Impossible de générer un numéro de compte unique");
}

function luhnCheckDigit(digitsWithoutCheck: string): string {
  let sum = 0;
  let double = true; // le check digit sera en position finale (traité comme pair depuis la droite)
  for (let i = digitsWithoutCheck.length - 1; i >= 0; i--) {
    let d = Number(digitsWithoutCheck[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  const checkDigit = (10 - (sum % 10)) % 10;
  return String(checkDigit);
}

/**
 * Génère un numéro de carte virtuelle INTERNE uniquement (préfixe 993 —
 * plage "assignation nationale" ISO/IEC 7812, hors réseaux Visa/Mastercard/Amex).
 * Ce n'est PAS un moyen de paiement réel, juste un identifiant interne EKBANKING.
 */
export function generateCardNumber(): string {
  const prefix = "993";
  const body = randomDigits(12); // 3 (préfixe) + 12 + 1 (check) = 16
  const withoutCheck = prefix + body;
  const check = luhnCheckDigit(withoutCheck);
  return withoutCheck + check;
}

export function generateCvv(): string {
  return randomDigits(3);
}
