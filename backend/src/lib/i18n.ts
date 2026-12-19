/**
 * EKBANKING — i18n côté serveur (Pack 9).
 *
 * Deux usages distincts :
 *
 * 1. Messages d'ERREUR renvoyés dans les réponses API. La stratégie retenue
 *    est de renvoyer un CODE stable (par ex. BENEFICIARY_NOT_FOUND) en plus
 *    du message FR, laissant le client résoudre la traduction via ses
 *    fichiers shared/i18n/<code>.json. Avantage : pas de duplication du
 *    catalogue serveur/client, et le code est stable dans les logs.
 *
 * 2. Messages rédigés PAR le serveur (e-mails, notifications Telegram au
 *    titulaire, rappels SMS). Ceux-là ne passent pas par le client — il
 *    faut un vrai catalogue serveur. On lit shared/i18n/<code>.json et on
 *    y résout la clé. La langue est prise dans l'ordre :
 *      a) User.preferredLanguage (si le destinataire est connu)
 *      b) En-tête Accept-Language de la requête
 *      c) Fallback fr
 *
 * NOTE: le catalogue serveur et client se partagent les MÊMES fichiers
 * (shared/i18n/*.json) — un seul fichier à maintenir par langue, lu par
 * les deux côtés. Fastify sert déjà ce dossier sous /shared/, donc une
 * modification est aussi distribuée au navigateur à la prochaine
 * navigation.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type Langue = "fr" | "en" | "de" | "ar" | "es" | "el";
export const LANGUES_SUPPORTEES: readonly Langue[] = ["fr", "en", "de", "ar", "es", "el"] as const;

type Dictionnaire = Record<string, unknown>;

const cacheDicos = new Map<Langue, Dictionnaire>();

/** Charge et met en cache un dictionnaire. */
async function charger(code: Langue): Promise<Dictionnaire> {
  const existant = cacheDicos.get(code);
  if (existant) return existant;
  /* Les fichiers sont partagés avec le front : /shared/i18n/<code>.json.
     Le chemin est relatif au projet, pas au binaire compilé. */
  const chemin = path.resolve(__dirname, "..", "..", "..", "shared", "i18n", `${code}.json`);
  try {
    const brut = await readFile(chemin, "utf8");
    const parsed = JSON.parse(brut) as Dictionnaire;
    cacheDicos.set(code, parsed);
    return parsed;
  } catch {
    /* Fichier manquant → dictionnaire vide. La résolution retombera sur
       FR. On n'écrit pas dans le cache pour permettre un rechargement
       après ajout du fichier (hot-reload dev). */
    return {};
  }
}

/** Résout « a.b.c » dans un dictionnaire arborescent. */
function resoudre(d: Dictionnaire, cle: string): string | null {
  const parties = cle.split(".");
  let ref: unknown = d;
  for (const p of parties) {
    if (ref && typeof ref === "object" && p in (ref as Record<string, unknown>)) {
      ref = (ref as Record<string, unknown>)[p];
    } else return null;
  }
  return typeof ref === "string" ? ref : null;
}

function interpoler(s: string, vars: Record<string, string | number> | undefined): string {
  if (!vars) return s;
  return s.replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
}

/**
 * Traduit une clé pour une langue. Fallback sur FR si la clé est absente,
 * fallback sur la clé brute si même le FR ne l'a pas. La fonction est
 * `async` parce qu'elle lit les JSON la première fois — les fois suivantes
 * c'est instantané (cache en mémoire).
 */
export async function t(
  cle: string,
  code: Langue | null | undefined,
  vars?: Record<string, string | number>,
): Promise<string> {
  const effective: Langue = code && LANGUES_SUPPORTEES.includes(code) ? code : "fr";
  const d = await charger(effective);
  let s = resoudre(d, cle);
  if (s == null && effective !== "fr") {
    s = resoudre(await charger("fr"), cle);
  }
  return interpoler(s ?? cle, vars);
}

/**
 * Parse l'en-tête Accept-Language d'une requête et retourne la meilleure
 * langue supportée, ou null si aucune ne matche. Exemple :
 *   « fr-CH;q=0.9, en;q=0.8, de;q=0.7 »  →  « fr ».
 */
export function parserAcceptLanguage(entete: string | undefined): Langue | null {
  if (!entete) return null;
  const candidats = entete.split(",").map((piece) => {
    const [tag = "", qParam] = piece.trim().split(";");
    const q = qParam && qParam.startsWith("q=") ? parseFloat(qParam.slice(2)) : 1;
    const base = (tag.toLowerCase().split("-")[0] ?? "") as string;
    return { base, q: Number.isFinite(q) ? q : 0 };
  }).sort((a, b) => b.q - a.q);
  for (const c of candidats) {
    if (LANGUES_SUPPORTEES.includes(c.base as Langue)) return c.base as Langue;
  }
  return null;
}

/**
 * Détermine la langue à utiliser pour un message adressé à un titulaire.
 * Priorité : 1) langue stockée en DB, 2) Accept-Language, 3) FR.
 */
export function choisirLangue(
  preferenceUser: string | null | undefined,
  acceptLanguage: string | undefined,
): Langue {
  if (preferenceUser && LANGUES_SUPPORTEES.includes(preferenceUser as Langue)) {
    return preferenceUser as Langue;
  }
  const depuisEntete = parserAcceptLanguage(acceptLanguage);
  return depuisEntete ?? "fr";
}
