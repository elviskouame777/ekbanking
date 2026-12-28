/**
 * Mise en forme des montants et des dates selon la langue d'un document ou d'un
 * e-mail. Aucun accès à la base : le choix de la langue est dans lib/langues.ts.
 */
import type { LangueSite } from "./devises.js";

export type Langue = LangueSite;

/* ── Montants et dates ──────────────────────────────────────────────────── */

const LOCALES: Record<Langue, string> = {
  fr: "fr-FR",
  en: "en-GB",
  es: "es-ES",
  de: "de-DE",
  ar: "ar-u-nu-latn",
  el: "el-GR",
};
/* Mêmes variantes qu'à l'écran (shared/site-config.js). */
const VARIANTES: Record<string, string> = {
  "fr:CAD": "fr-CA",
  "fr:CHF": "fr-CH",
  "en:USD": "en-US",
  "en:CAD": "en-CA",
};

export function locale(langue: Langue, devise?: string): string {
  return VARIANTES[`${langue}:${devise ?? ""}`] ?? LOCALES[langue];
}

/* Les polices PDF standard ne connaissent ni l'espace fine, ni le signe moins,
   ni les marques de sens qu'Intl insère. */
function simplifier(texte: string): string {
  return texte
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u200e\u200f\u061c]/g, "")
    .replace(/\u2212/g, "-");
}

function decimales(devise: string): number {
  try {
    return (
      new Intl.NumberFormat("en", { style: "currency", currency: devise }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** « 1 250,00 » — le montant seul, avec les décimales de la monnaie. */
export function nombre(
  valeur: { toString(): string } | number,
  devise: string,
  langue: Langue
): string {
  const n = Number(valeur.toString());
  let chiffres = decimales(devise);
  // Un solde en francs CFA qui porterait des centimes les montre quand même.
  if (Number(n.toFixed(chiffres)) !== Number(n.toFixed(2))) chiffres = 2;
  return simplifier(
    new Intl.NumberFormat(locale(langue, devise), {
      minimumFractionDigits: chiffres,
      maximumFractionDigits: chiffres,
    }).format(n)
  );
}

export function montant(
  valeur: { toString(): string } | number,
  devise: string,
  langue: Langue
): string {
  return `${nombre(valeur, devise, langue)} ${devise}`;
}

export function jour(d: Date, langue: Langue, devise?: string): string {
  return simplifier(
    d.toLocaleDateString(locale(langue, devise), {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    })
  );
}

export function heure(d: Date, langue: Langue): string {
  return simplifier(
    d.toLocaleTimeString(LOCALES[langue], {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
  );
}

export function horodatage(d: Date, langue: Langue): string {
  return simplifier(d.toLocaleString(LOCALES[langue], { hourCycle: "h23" }));
}

/** « Bonjour {prenom} » → valeurs insérées. */
export function remplir(modele: string, valeurs: Record<string, string>): string {
  return modele.replace(/\{(\w+)\}/g, (tout, cle: string) => valeurs[cle] ?? tout);
}
