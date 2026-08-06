import crypto from "node:crypto";
import { prisma } from "./prisma.js";

/**
 * Génération et validation d'IBAN.
 *
 * Les IBAN produits ont une clé de contrôle mod-97 RÉELLEMENT valide (ils passent
 * la validation d'un logiciel bancaire), mais le code banque utilisé (99999) n'est
 * attribué à aucun établissement enregistré : ces IBAN identifient des comptes
 * EKBANKING et ne correspondent à aucun compte réel ailleurs.
 */

/** Code banque interne — volontairement hors des plages attribuées aux banques réelles. */
const BANK_CODE = "99999";

/** Longueur totale de l'IBAN par pays (les plus courants). */
const IBAN_LENGTH: Record<string, number> = {
  FR: 27,
  MA: 28,
  BE: 16,
  DE: 22,
  ES: 24,
  PT: 25,
  IT: 27,
  CH: 21,
  LU: 20,
  NL: 18,
  SN: 28,
  CI: 28,
  BJ: 28,
  ML: 28,
  BF: 28,
  TG: 28,
  NE: 28,
  CM: 27,
  GA: 27,
  TN: 24,
  DZ: 26,
};

export const SUPPORTED_IBAN_COUNTRIES = Object.keys(IBAN_LENGTH);

/** Convertit les lettres en chiffres (A=10 … Z=35) pour le calcul mod-97. */
function toNumeric(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 65 && code <= 90) out += String(code - 55);
    else if (code >= 97 && code <= 122) out += String(code - 87);
    else out += ch;
  }
  return out;
}

/** mod 97 sur une chaîne de chiffres trop longue pour un Number. */
function mod97(numeric: string): number {
  let remainder = 0;
  for (const digit of numeric) {
    remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

export function normalizeIban(value: string): string {
  return value.replace(/[\s-]/g, "").toUpperCase();
}

/** Vérifie la structure ET la clé de contrôle mod-97 (doit valoir 1). */
export function isValidIban(value: string): boolean {
  const iban = normalizeIban(value);
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const expected = IBAN_LENGTH[iban.slice(0, 2)];
  if (expected && iban.length !== expected) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  return mod97(toNumeric(rearranged)) === 1;
}

/** Groupe l'IBAN par blocs de 4 pour l'affichage. */
export function formatIban(value: string): string {
  return normalizeIban(value).replace(/(.{4})/g, "$1 ").trim();
}

function randomDigits(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += crypto.randomInt(0, 10).toString();
  return out;
}

/**
 * Fabrique un IBAN dont la clé de contrôle est calculée (donc valide),
 * pour le pays demandé. Le BBAN commence par le code banque interne.
 */
export function buildIban(countryCode: string): string {
  const country = countryCode.toUpperCase();
  const total = IBAN_LENGTH[country];
  if (!total) throw new Error(`Pays IBAN non pris en charge : ${country}`);

  const bbanLength = total - 4; // 2 lettres pays + 2 chiffres de clé
  const bban = (BANK_CODE + randomDigits(Math.max(bbanLength - BANK_CODE.length, 0))).slice(0, bbanLength);

  // Clé de contrôle : 98 - (mod97 du BBAN + pays + "00")
  const check = 98 - mod97(toNumeric(bban + country + "00"));
  return `${country}${String(check).padStart(2, "0")}${bban}`;
}

/** Génère un IBAN valide et non déjà attribué à un autre compte. */
export async function generateUniqueIban(countryCode: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = buildIban(countryCode);
    if (!isValidIban(candidate)) continue; // filet : ne sort jamais un IBAN invalide
    const taken = await prisma.account.findUnique({ where: { iban: candidate } });
    if (!taken) return candidate;
  }
  throw new Error("Impossible de générer un IBAN unique");
}
