import crypto from "node:crypto";
import { prisma } from "./prisma.js";

/**
 * Génération et validation d'IBAN.
 *
 * Les IBAN produits ont une clé de contrôle mod-97 RÉELLEMENT valide (ils passent
 * la validation d'un logiciel bancaire), mais le code banque utilisé (99999) n'est
 * attribué à aucun établissement enregistré : ces IBAN identifient des comptes
 * OpenBanking et ne correspondent à aucun compte réel ailleurs.
 */

/** Code banque interne — volontairement hors des plages attribuées aux banques réelles. */
const BANK_CODE = "99999";

/* ═══════════════════════════════════════════════════════════════════════════
   REGISTRE DES LONGUEURS — QUI UTILISE L'IBAN, ET SUR COMBIEN DE CARACTÈRES

   Cette table répond à une seule question : « le pays XX utilise-t-il l'IBAN,
   et si oui, quelle est la longueur EXACTE de ses IBAN ? ». Elle est la seule
   autorité sur ce point dans tout le produit.

   ── POURQUOI LA CLÉ mod-97 NE SUFFIT PAS ─────────────────────────────────
   La clé mod-97 est un contrôle de COHÉRENCE, pas de LONGUEUR : on fabrique un
   IBAN dont la clé tombe juste sur n'importe quel nombre de caractères. Tant
   que la longueur n'était contrôlée que pour les pays présents dans cette
   table, « GB5299999123459999 » (18 caractères, alors qu'un IBAN britannique
   en compte 22) était accepté. Un ordre parti avec un IBAN trop court n'est
   pas refusé à la saisie : il est rejeté par la banque correspondante des
   jours plus tard, frais à la charge du client.

   ── RÈGLE POUR UN PAYS ABSENT DE CETTE TABLE ─────────────────────────────
   AUCUN IBAN N'EST ACCEPTÉ. C'est l'inverse exact de l'ancien comportement,
   qui acceptait n'importe quelle longueur de 14 à 34 caractères dès lors que
   la clé tombait juste. Deux familles de pays sont absentes, et la règle est
   la bonne réponse pour les deux :

     • les pays qui N'UTILISENT PAS l'IBAN — États-Unis, Canada, Japon, Chine,
       Inde, Afrique du Sud, Nigeria… Ils sont la majorité du monde. Le champ
       IBAN n'a aucun sens chez eux : la coordonnée à demander est le numéro de
       compte, avec le BIC de la banque (voir lib/coordonneesBancaires.ts) ;
     • les pays pour lesquels nous ne disposons PAS d'une longueur sûre
       (Tchad, Congo, Centrafrique, Madagascar : des formats circulent hors du
       registre officiel). Les traiter comme « sans IBAN » demande au client un
       numéro de compte, ce qui fonctionne, plutôt que de valider une longueur
       inventée, ce qui tromperait tout le monde.

   Ajouter un pays ICI, c'est déclarer que la banque sait CONTRÔLER ses IBAN.
   On n'y ajoute donc rien « au cas où » : la longueur vient du registre
   officiel IBAN (ISO 13616), ou elle ne vient pas.
   ═══════════════════════════════════════════════════════════════════════════ */

const IBAN_LENGTH: Record<string, number> = {
  // ── Zone SEPA : les 37 pays du sélecteur de virement, tous à IBAN ────────
  AD: 24,
  AT: 20,
  BE: 16,
  BG: 22,
  CH: 21,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FR: 27,
  GB: 22,
  GI: 23,
  GR: 27,
  HR: 21,
  HU: 28,
  IE: 22,
  IS: 26,
  IT: 27,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MT: 31,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  RO: 24,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  VA: 22,

  // ── Hors SEPA, au registre officiel ISO 13616 ────────────────────────────
  AE: 23,
  BR: 29,
  DO: 28,
  EG: 29,
  IL: 23,
  KW: 30,
  LB: 28,
  MA: 28,
  MR: 27,
  MU: 30,
  QA: 29,
  SA: 24,
  TN: 24,
  TR: 26,

  /* ── UEMOA / CEMAC / Algérie — HORS registre officiel ────────────────────
     Ces longueurs ne figurent pas au registre ISO 13616 : ce sont des formats
     réellement en circulation dans ces zones, retenus comme choix produit dès
     l'origine du projet. Elles restent en place — les retirer refuserait des
     coordonnées que la banque accepte depuis toujours — mais elles ne valent
     PAS précédent : on n'invente pas une longueur de plus sur ce modèle. */
  BF: 28,
  BJ: 28,
  CI: 28,
  CM: 27,
  DZ: 26,
  GA: 27,
  ML: 28,
  NE: 28,
  SN: 28,
  TG: 28,
};

/**
 * Pays où la banque sait FABRIQUER son propre IBAN (buildIban).
 *
 * ⚠️ LISTE DISTINCTE du registre ci-dessus, et volontairement beaucoup plus
 * courte. Le registre sert à ACCEPTER l'IBAN d'un tiers ; cette liste-ci sert à
 * ÉMETTRE l'IBAN d'un compte OpenBanking, ce qui est un tout autre engagement :
 * buildIban ne pose que des chiffres après la clé, ce qui ne convient pas aux
 * pays dont le BBAN comporte des lettres à position fixe. Enrichir le registre
 * ne doit donc JAMAIS enrichir cette liste, sinon un administrateur pourrait
 * choisir « Malte » comme pays d'IBAN de la banque et faire naître des IBAN
 * structurellement faux. Elle est reprise telle quelle par l'écran
 * d'administration (routes/adminSite.ts).
 */
export const SUPPORTED_IBAN_COUNTRIES = [
  "FR",
  "MA",
  "BE",
  "DE",
  "ES",
  "PT",
  "IT",
  "CH",
  "LU",
  "NL",
  "SN",
  "CI",
  "BJ",
  "ML",
  "BF",
  "TG",
  "NE",
  "CM",
  "GA",
  "TN",
  "DZ",
];

/** Le pays utilise-t-il l'IBAN, au sens du registre ci-dessus ? */
export function paysUtiliseIban(countryCode: string | null | undefined): boolean {
  if (!countryCode) return false;
  return IBAN_LENGTH[countryCode.toUpperCase()] !== undefined;
}

/** Longueur exacte attendue pour ce pays, ou null s'il n'est pas au registre. */
export function longueurIbanAttendue(countryCode: string | null | undefined): number | null {
  if (!countryCode) return null;
  return IBAN_LENGTH[countryCode.toUpperCase()] ?? null;
}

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

/**
 * Motif de refus d'un IBAN. Chacun appelle une phrase DIFFÉRENTE côté client :
 * « ce pays n'utilise pas l'IBAN » et « il vous manque quatre caractères » ne
 * se corrigent pas de la même façon.
 */
export type MotifIbanRefuse =
  /** Ni « deux lettres + deux chiffres + alphanumériques », ni la taille minimale. */
  | "FORME"
  /** Pays absent du registre : la banque ne contrôle aucun IBAN de ce pays. */
  | "PAYS_SANS_IBAN"
  /** Bon pays, mauvais nombre de caractères. */
  | "LONGUEUR"
  /** Forme et longueur correctes, clé mod-97 fausse : faute de frappe. */
  | "CLE";

export type VerdictIban =
  | { ok: true; iban: string; pays: string; longueur: number }
  | {
      ok: false;
      motif: MotifIbanRefuse;
      /** L'IBAN normalisé (sans espace, en majuscules) tel qu'il a été examiné. */
      iban: string;
      /** Les deux premières lettres, si la forme permettait de les lire. */
      pays: string | null;
      /** Longueur exigée par le registre pour ce pays, si le pays y figure. */
      longueurAttendue: number | null;
      longueurSaisie: number;
    };

/**
 * Contrôle complet d'un IBAN : forme, pays AU REGISTRE, longueur exacte, puis
 * clé mod-97 — dans cet ordre, du plus structurel au plus fin.
 *
 * Ce que cette fonction NE fait PAS : comparer l'IBAN au pays CHOISI par le
 * client. Cette comparaison-là demande de nommer les deux pays en français, ce
 * que seul lib/coordonneesBancaires.ts sait faire ; l'importer ici créerait un
 * cycle. Elle y est donc écrite, une fois, pour tous les canaux.
 */
export function controlerIban(value: string): VerdictIban {
  const iban = normalizeIban(value);
  const longueurSaisie = iban.length;

  /* Premier filtre, volontairement large : deux lettres de pays, deux chiffres
     de clé, puis 10 à 30 caractères alphanumériques (soit 14 à 34 en tout, les
     bornes physiques de la norme). Ce n'est PAS le contrôle de longueur — c'est
     la table qui le fait, juste en dessous, pays par pays. */
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(iban)) {
    return { ok: false, motif: "FORME", iban, pays: null, longueurAttendue: null, longueurSaisie };
  }

  const pays = iban.slice(0, 2);
  const attendue = IBAN_LENGTH[pays];

  // Pays hors registre : aucun IBAN accepté (voir l'en-tête de la table).
  if (attendue === undefined) {
    return {
      ok: false,
      motif: "PAYS_SANS_IBAN",
      iban,
      pays,
      longueurAttendue: null,
      longueurSaisie,
    };
  }
  if (longueurSaisie !== attendue) {
    return { ok: false, motif: "LONGUEUR", iban, pays, longueurAttendue: attendue, longueurSaisie };
  }

  const rearranged = iban.slice(4) + iban.slice(0, 4);
  if (mod97(toNumeric(rearranged)) !== 1) {
    return { ok: false, motif: "CLE", iban, pays, longueurAttendue: attendue, longueurSaisie };
  }
  return { ok: true, iban, pays, longueur: attendue };
}

/**
 * Vérifie la structure, la LONGUEUR DU PAYS et la clé de contrôle mod-97.
 *
 * Réponse binaire pour les appelants qui n'ont pas de message à composer.
 * Depuis l'ajout du registre, un IBAN dont le pays n'y figure pas est refusé :
 * c'est ce qui referme le contrôle au-delà de lib/coordonneesBancaires.ts —
 * saisie d'héritage du carnet de bénéficiaires et pose manuelle de l'IBAN d'un
 * compte par un administrateur passent toutes deux par ici.
 */
export function isValidIban(value: string): boolean {
  return controlerIban(value).ok;
}

/** Groupe l'IBAN par blocs de 4 pour l'affichage. */
export function formatIban(value: string): string {
  return normalizeIban(value)
    .replace(/(.{4})/g, "$1 ")
    .trim();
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
  /* La liste d'ÉMISSION, jamais le registre : celui-ci s'est enrichi pour
     accepter les IBAN du monde entier, ce qui n'autorise pas à en fabriquer. */
  const total = SUPPORTED_IBAN_COUNTRIES.includes(country) ? IBAN_LENGTH[country] : undefined;
  if (!total) throw new Error(`Pays IBAN non pris en charge : ${country}`);

  const bbanLength = total - 4; // 2 lettres pays + 2 chiffres de clé
  const bban = (BANK_CODE + randomDigits(Math.max(bbanLength - BANK_CODE.length, 0))).slice(
    0,
    bbanLength
  );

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
