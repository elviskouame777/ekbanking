import crypto from "node:crypto";
import { prisma } from "./prisma.js";
import { env } from "./env.js";

/**
 * UNE BANQUE, UNE ADRESSE.
 *
 * Chaque banque créée par le super admin répond sur son sous-domaine
 * (« acme.<domaine principal> ») et, si on lui en donne un, sur son propre
 * domaine. Le nom d'hôte de la requête ne sert qu'à CHOISIR une banque parmi
 * celles de la base : les liens envoyés aux clients sont toujours fabriqués
 * depuis la base et PUBLIC_BASE_URL, jamais recopiés d'un en-tête.
 */

/** Identifiant de CETTE installation, pour vérifier qu'une adresse arrive bien ici. */
export const INSTANCE_ID = crypto.randomUUID();

const NOM_DE_DOMAINE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface BanqueHote {
  id: string;
  slug: string;
  name: string;
  domain: string | null;
  brandPrefix: string;
  brandSuffix: string;
  primaryColor: string;
  secondaryColor: string;
  themePreset: string;
  logoUrl: string | null;
  faviconUrl: string | null;
  language: string | null;
  languageChoice: boolean;
  currency: string | null;
}

export const SELECTION_BANQUE = {
  id: true,
  slug: true,
  name: true,
  domain: true,
  brandPrefix: true,
  brandSuffix: true,
  primaryColor: true,
  secondaryColor: true,
  themePreset: true,
  logoUrl: true,
  faviconUrl: true,
  language: true,
  languageChoice: true,
  currency: true,
} as const;

/** « https://www.Exemple.com/page » → « exemple.com ». Chaîne vide si ce n'est pas un domaine. */
export function normaliserDomaine(brut: unknown): string {
  const hote = String(brut ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.$/, "")
    .replace(/^www\./, "");
  return NOM_DE_DOMAINE.test(hote) ? hote : "";
}

/** Le domaine de la banque principale, lu dans PUBLIC_BASE_URL. NULL sur une IP ou « localhost ». */
export function adressePrincipale(): { protocole: string; hote: string; port: string } | null {
  if (!env.publicBaseUrl) return null;
  try {
    const u = new URL(env.publicBaseUrl);
    const hote = normaliserDomaine(u.hostname);
    return hote ? { protocole: u.protocol, hote, port: u.port } : null;
  } catch {
    return null;
  }
}

/** Adresse publique d'une banque, ou NULL tant qu'on ne peut pas en fabriquer une. */
export function urlDeBanque(banque: { slug: string; domain: string | null }): string | null {
  const principale = adressePrincipale();
  const hote = banque.domain || (principale ? `${banque.slug}.${principale.hote}` : "");
  if (!hote) return null;
  const port = principale?.port ? `:${principale.port}` : "";
  return `${principale?.protocole ?? "https:"}//${hote}${port}`;
}

let cache: { jusqua: number; liste: BanqueHote[] } | null = null;

export function oublierBanques(): void {
  cache = null;
}

async function toutesLesBanques(): Promise<BanqueHote[]> {
  if (cache && cache.jusqua > Date.now()) return cache.liste;
  const liste = await prisma.bank.findMany({ select: SELECTION_BANQUE });
  cache = { jusqua: Date.now() + 15_000, liste };
  return liste;
}

/** La banque désignée par l'en-tête Host, ou NULL pour la banque principale. */
export async function banqueDeLHote(entete: unknown): Promise<BanqueHote | null> {
  const hote = normaliserDomaine(entete);
  if (!hote) return null;
  const principale = adressePrincipale();
  if (principale && hote === principale.hote) return null;

  const banques = await toutesLesBanques();
  const parDomaine = banques.find((b) => b.domain === hote);
  if (parDomaine) return parDomaine;
  if (!principale || !hote.endsWith(`.${principale.hote}`)) return null;
  const slug = hote.slice(0, -(principale.hote.length + 1));
  return banques.find((b) => b.slug === slug) ?? null;
}

export async function banqueDuSlug(slug: string): Promise<BanqueHote | null> {
  return (await toutesLesBanques()).find((b) => b.slug === slug) ?? null;
}

/** La banque d'un client, ou NULL pour la banque principale. */
export async function banqueDuClient(userId: string): Promise<BanqueHote | null> {
  const client = await prisma.user.findUnique({
    where: { id: userId },
    select: { bank: { select: SELECTION_BANQUE } },
  });
  return client?.bank ?? null;
}

/** La banque du client à qui l'on écrit. Ne lève jamais : un courrier part quand même. */
export async function banqueDuDestinataire(email: string): Promise<BanqueHote | null> {
  try {
    const client = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { bank: { select: SELECTION_BANQUE } },
    });
    return client?.bank ?? null;
  } catch {
    return null;
  }
}

export function nomDeMarque(banque: { name: string; brandPrefix: string; brandSuffix: string }) {
  return banque.brandPrefix
    ? {
        prefix: banque.brandPrefix,
        suffix: banque.brandSuffix,
        full: banque.brandPrefix + banque.brandSuffix,
      }
    : { prefix: banque.name, suffix: "", full: banque.name };
}

/** Sur l'adresse d'une banque, seuls ses clients entrent. L'adresse principale reste ouverte à tous. */
export function clientHorsBanque(
  banque: BanqueHote | null,
  client: { bankId: string | null }
): boolean {
  return !!banque && client.bankId !== banque.id;
}

export function adminHorsBanque(
  banque: BanqueHote | null,
  admin: { role: string; bankId: string | null }
): boolean {
  return !!banque && admin.role !== "SUPERADMIN" && admin.bankId !== banque.id;
}

/**
 * Couleur des boutons : la couleur choisie, assombrie au besoin jusqu'à ce que
 * le texte blanc posé dessus reste lisible (contraste 4,5). Le logo, lui, garde
 * la couleur exacte.
 */
export function lisibleSousBlanc(hex: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  let rvb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const contraste = (c: number[]) => {
    const [r, v, b] = c.map((x) => {
      const s = x / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 1.05 / (0.2126 * r! + 0.7152 * v! + 0.0722 * b! + 0.05);
  };
  while (contraste(rvb) < 4.5) rvb = rvb.map((x) => Math.floor(x * 0.92));
  return "#" + rvb.map((x) => x.toString(16).padStart(2, "0")).join("");
}

/* ── Logo ─────────────────────────────────────────────────────────────────
   Même dessin que shared/img/logo.svg, aux couleurs de la banque. */

function clair(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 160;
}

export function logoSvg(
  banque: { primaryColor: string; secondaryColor: string },
  variante: "tuile" | "carte"
): string {
  const hex = (c: string, defaut: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : defaut);
  const fond = hex(banque.primaryColor, "#1A1A1A");
  const point = hex(banque.secondaryColor, "#4ED3A0");
  const anneau = variante === "tuile" && clair(fond) ? "#1A1A1A" : "#FFFFFF";
  const tuile =
    variante === "tuile" ? `<rect width="512" height="512" rx="120" fill="${fond}"/>` : "";
  const vue = variante === "tuile" ? "0 0 512 512" : "97 97 318 318";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vue}" width="120" height="120">${tuile}` +
    `<path d="M382.1 233.8A128 128 0 1 1 278.2 129.9" fill="none" stroke="${anneau}" stroke-width="62" stroke-linecap="round"/>` +
    `<circle cx="346.5" cy="165.5" r="34" fill="${point}"/></svg>`
  );
}
