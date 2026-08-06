import crypto from "node:crypto";
import { generateSecret, generateURI, verify } from "otplib";
import QRCode from "qrcode";

/**
 * DOUBLE AUTHENTIFICATION PAR CODE À USAGE UNIQUE (TOTP, RFC 6238).
 *
 * Enveloppe mince autour d'otplib : le reste du code ne connaît que les quatre
 * verbes ci-dessous, jamais les options de la bibliothèque. Cela évite que
 * chaque appelant choisisse sa propre tolérance de temps — le paramètre le plus
 * facile à régler trop large.
 *
 * POURQUOI TOTP ET RIEN D'AUTRE : la banque n'a ni serveur SMTP configuré, ni
 * passerelle SMS. Un second facteur « par email » ou « par SMS » n'aurait aucun
 * canal pour partir. Le TOTP se calcule hors ligne dans l'application du client
 * (Google Authenticator, Authy, FreeOTP…) : il ne dépend d'aucun réseau.
 */

/** Période standard, celle qu'attendent toutes les applications d'authentification. */
const PERIODE_SECONDES = 30;

/**
 * Tolérance de ± UN intervalle (30 s avant, 30 s après).
 *
 * Sans tolérance, un client dont le téléphone dérive de quelques secondes — ou
 * qui saisit son code à cheval sur deux intervalles — se voit refusé alors qu'il
 * a tout fait correctement. Au-delà d'un intervalle, en revanche, on allongerait
 * la durée de vie de chaque code sans nécessité : un code intercepté resterait
 * rejouable plus longtemps.
 */
const TOLERANCE_SECONDES = PERIODE_SECONDES;

/** Longueur du secret : 20 octets, la valeur recommandée par la RFC 4226. */
const OCTETS_SECRET = 20;

/** Un code TOTP : exactement 6 chiffres. */
const MOTIF_CODE = /^[0-9]{6}$/;

// ─────────────────────────────────────────────────────────────────────────────
// Secret et enrôlement
// ─────────────────────────────────────────────────────────────────────────────

/** Nouveau secret en base32 (le format que lisent les applications). */
export function genererSecretTotp(): string {
  return generateSecret({ length: OCTETS_SECRET });
}

/**
 * URI `otpauth://` à encoder dans le QR code d'enrôlement.
 * `label` est l'identifiant montré dans l'application : l'email du titulaire.
 */
export function construireUriOtpauth(options: {
  secret: string;
  label: string;
  issuer: string;
}): string {
  return generateURI({
    strategy: "totp",
    issuer: options.issuer,
    label: options.label,
    secret: options.secret,
    period: PERIODE_SECONDES,
    digits: 6,
  });
}

/**
 * QR code de l'URI, en image PNG `data:` — GÉNÉRÉE ICI, sur le serveur.
 *
 * Jamais par une API tierce du type api.qrserver.com : l'URI otpauth CONTIENT le
 * secret. L'envoyer à un service extérieur pour qu'il en dessine l'image, c'est
 * lui confier le second facteur de tous les clients de la banque.
 */
export function qrCodeDataUrl(texte: string): Promise<string> {
  return QRCode.toDataURL(texte, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 240,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Vérification
// ─────────────────────────────────────────────────────────────────────────────

/** Retire espaces et tirets : les applications affichent souvent « 123 456 ». */
export function normaliserCode(saisie: string): string {
  return saisie.replace(/[\s-]/g, "");
}

/**
 * Le code saisi correspond-il au secret, à ± un intervalle près ?
 *
 * Ne lève JAMAIS : otplib rejette par une exception un jeton qui n'a pas la
 * bonne forme (« Token must be 6 digits »). Laisser remonter cette exception
 * transformerait une faute de frappe en erreur 500 ; ici, une saisie malformée
 * est simplement un code faux.
 */
export async function verifierCodeTotp(secret: string, codeSaisi: string): Promise<boolean> {
  const code = normaliserCode(codeSaisi);
  if (!MOTIF_CODE.test(code)) return false;
  try {
    const resultat = await verify({
      secret,
      token: code,
      period: PERIODE_SECONDES,
      digits: 6,
      epochTolerance: TOLERANCE_SECONDES,
    });
    return resultat.valid === true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Codes de secours
// ─────────────────────────────────────────────────────────────────────────────

export const NOMBRE_CODES_SECOURS = 8;

/**
 * Alphabet sans I, O, 0, 1 : ces caractères se confondent à la lecture, et un
 * code de secours se recopie à la main depuis une feuille de papier.
 */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LONGUEUR_BLOC = 5;

/** Un code de secours enregistré : empreinte + instant de consommation. */
export interface CodeSecoursStocke {
  /** Empreinte SHA-256 hexadécimale du code normalisé. */
  h: string;
  /** Date ISO de l'usage, ou null si le code est encore disponible. */
  u: string | null;
}

/**
 * Empreinte SHA-256 du code.
 *
 * Pas bcrypt : un code de secours n'est pas choisi par un humain, il est TIRÉ AU
 * SORT sur 10 caractères d'un alphabet de 32, soit 50 bits d'entropie. Il n'y a
 * rien à ralentir — on ne devine pas 2^50 possibilités. bcrypt, lui, obligerait
 * à éprouver jusqu'à huit hachages délibérément lents à chaque connexion de
 * secours, ce qui offrirait un levier d'épuisement CPU sur une route publique.
 * C'est exactement le raisonnement déjà tenu pour verificationTokenHash.
 */
function empreinte(code: string): string {
  return crypto.createHash("sha256").update(normaliserCodeSecours(code), "utf8").digest("hex");
}

/** Majuscules, sans séparateurs : « abcde-fghij » et « ABCDEFGHIJ » sont le même code. */
export function normaliserCodeSecours(saisie: string): string {
  return saisie.replace(/[\s-]/g, "").toUpperCase();
}

/** Tirage uniforme dans l'alphabet, sans biais modulo. */
function caractereAleatoire(): string {
  // 256 n'est pas un multiple de 32 ? Il l'est (8 × 32) : le modulo est ici sans biais.
  const octet = crypto.randomBytes(1)[0]!;
  return ALPHABET[octet % ALPHABET.length]!;
}

function genererUnCode(): string {
  let bloc1 = "";
  let bloc2 = "";
  for (let i = 0; i < LONGUEUR_BLOC; i += 1) bloc1 += caractereAleatoire();
  for (let i = 0; i < LONGUEUR_BLOC; i += 1) bloc2 += caractereAleatoire();
  return `${bloc1}-${bloc2}`;
}

/**
 * Huit codes à usage unique, rendus EN CLAIR à l'appelant (qui les montre une
 * seule fois au client) et sous forme d'empreintes (qui, elles, sont stockées).
 */
export function genererCodesSecours(): { enClair: string[]; stockes: CodeSecoursStocke[] } {
  const enClair: string[] = [];
  for (let i = 0; i < NOMBRE_CODES_SECOURS; i += 1) enClair.push(genererUnCode());
  return {
    enClair,
    stockes: enClair.map((code) => ({ h: empreinte(code), u: null })),
  };
}

/** Relit la colonne JSON sans jamais lever : une valeur abîmée vaut « aucun code ». */
export function lireCodesSecours(brut: string | null | undefined): CodeSecoursStocke[] {
  if (!brut) return [];
  try {
    const parse: unknown = JSON.parse(brut);
    if (!Array.isArray(parse)) return [];
    return parse
      .filter((e): e is { h: unknown; u?: unknown } => !!e && typeof e === "object")
      .filter((e) => typeof e.h === "string" && e.h.length > 0)
      .map((e) => ({ h: e.h as string, u: typeof e.u === "string" ? e.u : null }));
  } catch {
    return [];
  }
}

export function compterCodesSecoursRestants(brut: string | null | undefined): number {
  return lireCodesSecours(brut).filter((c) => c.u === null).length;
}

/**
 * Consomme un code de secours s'il correspond à une empreinte encore disponible.
 *
 * Renvoie la nouvelle valeur à écrire en base, ou null si aucun code ne
 * correspond. La comparaison est à temps constant : comparer des empreintes avec
 * `===` laisse fuir, par la durée, le nombre de caractères communs.
 * L'appelant DOIT écrire la valeur renvoyée avant de délivrer quoi que ce soit —
 * c'est cette écriture qui rend le code inutilisable une seconde fois.
 */
export function consommerCodeSecours(
  brut: string | null | undefined,
  codeSaisi: string
): string | null {
  const codes = lireCodesSecours(brut);
  if (codes.length === 0) return null;

  const attendu = Buffer.from(empreinte(codeSaisi), "utf8");
  let index = -1;
  for (let i = 0; i < codes.length; i += 1) {
    const candidat = codes[i]!;
    if (candidat.u !== null) continue;
    const reference = Buffer.from(candidat.h, "utf8");
    if (reference.length !== attendu.length) continue;
    if (crypto.timingSafeEqual(reference, attendu)) index = i;
  }
  if (index < 0) return null;

  codes[index]!.u = new Date().toISOString();
  return JSON.stringify(codes);
}

export function serialiserCodesSecours(codes: CodeSecoursStocke[]): string {
  return JSON.stringify(codes);
}
