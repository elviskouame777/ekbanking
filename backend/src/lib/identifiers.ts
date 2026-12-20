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
 * Numéro de compte interne OpenBanking — pas une IBAN, pas de compat SWIFT.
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

/* ═══════════════════════════════════════════════════════════════════════════
   NUMÉRO CLIENT — L'IDENTIFIANT DE CONNEXION

   Dix chiffres, le premier n'étant JAMAIS un zéro : un identifiant qui commence
   par 0 se fait tronquer par le moindre tableur (« 0123456789 » devient
   123456789) ou par un champ de saisie « numérique ». Le client repartirait
   alors avec un numéro faux qu'il ne pourrait pas soupçonner.

   Aléa CRYPTOGRAPHIQUE (crypto.randomInt), comme pour les numéros de compte :
   Math.random() est prévisible à partir de quelques tirages, et deviner les
   numéros clients d'une banque revient à se donner la liste de ses titulaires.
   Ce n'est pas un secret pour autant — le mot de passe et le second facteur
   restent ce qui protège le compte.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Longueur imposée, partagée par la génération et par la normalisation. */
export const LONGUEUR_NUMERO_CLIENT = 10;

/**
 * Numéro tel qu'il est stocké et comparé : uniquement les chiffres.
 *
 * À la saisie, un client recopie volontiers son numéro avec des espaces ou des
 * tirets (« 68 35 65 10 15 »), tel qu'il l'a noté ou tel qu'un conseiller le lui
 * a dicté. Refuser cette forme serait le renvoyer à un « identifiant incorrect »
 * incompréhensible, alors qu'il a tapé le bon numéro.
 *
 * Rend une chaîne vide si ce qui reste n'a pas la forme attendue : l'appelant
 * doit alors répondre exactement comme pour un numéro inconnu.
 */
export function normalizeCustomerNumber(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // Borné avant tout traitement : une « saisie » de 4 Ko n'a pas à traverser
  // une expression régulière ni à devenir une clé de recherche.
  const chiffres = raw.slice(0, 64).replace(/\D+/g, "");
  return /^[1-9][0-9]{9}$/.test(chiffres) ? chiffres : "";
}

/**
 * Attribue un numéro client libre. Même stratégie que generateAccountNumber() :
 * on tire, on vérifie l'unicité en base, on recommence. L'index unique de la
 * colonne reste le juge de paix en cas de course entre deux inscriptions
 * simultanées (l'appelant traite alors le P2002).
 */
export async function generateCustomerNumber(): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    // Premier chiffre tiré dans 1-9, les neuf autres dans 0-9.
    const candidate = crypto.randomInt(1, 10).toString() + randomDigits(LONGUEUR_NUMERO_CLIENT - 1);
    const exists = await prisma.user.findUnique({
      where: { customerNumber: candidate },
      select: { id: true },
    });
    if (!exists) return candidate;
  }
  throw new Error("Impossible de générer un numéro client unique");
}

/** « 6835651015 » → « 68 35 65 10 15 » : lisible, et dictable au téléphone. */
export function formatCustomerNumber(numero?: string | null): string | null {
  if (!numero) return null;
  const chiffres = numero.replace(/\D+/g, "");
  if (chiffres.length !== LONGUEUR_NUMERO_CLIENT) return numero;
  return chiffres.replace(/(\d{2})(?=\d)/g, "$1 ").trim();
}

/* ═══════════════════════════════════════════════════════════════════════════
   RÉFÉRENCE D'UN VIREMENT

   Le modèle Transfer n'a AUCUNE colonne de référence : on dérive un identifiant
   court, stable et dictable de son identifiant technique.

   ⚠️ CETTE FONCTION EST LA SEULE SOURCE DE LA RÉFÉRENCE. Elle vit ici, et non
   dans routes/transfers.ts où elle est née, parce que DEUX écrits la citent
   désormais : le courrier envoyé au client (« virement_execute », variable
   {{reference}}) et l'avis de virement PDF. Deux formules différentes pour la
   même opération rendraient impossible le rapprochement entre le PDF que le
   client montre et le courrier qu'il a reçu — et un conseiller ne retrouverait
   pas l'opération à partir de la référence qu'on lui dicte.
   ═══════════════════════════════════════════════════════════════════════════ */

/** « VIR-3F2A9C10B7 » — dérivée de l'identifiant, donc stable et sans état. */
export function referenceVirement(transfer: { id: string }): string {
  return `VIR-${transfer.id.replace(/-/g, "").slice(0, 10).toUpperCase()}`;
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
 * Ce n'est PAS un moyen de paiement réel, juste un identifiant interne OpenBanking.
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
