/**
 * Devises et langues proposées au super admin, pour la plateforme et par banque.
 *
 * Les devises sont des ÉTIQUETTES : OpenBanking ne convertit jamais un montant
 * d'une devise à l'autre, ni à la création d'un compte ni au changement.
 */

/** Les plus utilisées, avec leur libellé maison : elles ouvrent la liste. */
const COURANTES = [
  { code: "XOF", libelle: "Franc CFA (UEMOA)", symbole: "F CFA" },
  { code: "XAF", libelle: "Franc CFA (CEMAC)", symbole: "FCFA" },
  { code: "EUR", libelle: "Euro", symbole: "€" },
  { code: "USD", libelle: "Dollar américain", symbole: "$" },
  { code: "MAD", libelle: "Dirham marocain", symbole: "DH" },
  { code: "GBP", libelle: "Livre sterling", symbole: "£" },
  { code: "CHF", libelle: "Franc suisse", symbole: "CHF" },
  { code: "CAD", libelle: "Dollar canadien", symbole: "$ CA" },
  { code: "NGN", libelle: "Naira nigérian", symbole: "₦" },
  { code: "GHS", libelle: "Cedi ghanéen", symbole: "₵" },
  { code: "TND", libelle: "Dinar tunisien", symbole: "DT" },
  { code: "DZD", libelle: "Dinar algérien", symbole: "DA" },
];

/** Le reste des monnaies en circulation (ISO 4217). */
const AUTRES = (
  "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN " +
  "BWP BYN BZD CDF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP EGP ERN ETB FJD FKP GEL GIP GMD " +
  "GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW " +
  "KWD KYD KZT LAK LBP LKR LRD LSL LYD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN " +
  "NAD NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG " +
  "SEK SGD SHP SLE SOS SRD SSP STN SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH UGX UYU UZS " +
  "VES VND VUV WST XCD XPF YER ZAR ZMW ZWG"
).split(" ");

const noms = new Intl.DisplayNames(["fr"], { type: "currency" });

function enMajuscule(texte: string): string {
  return texte.charAt(0).toUpperCase() + texte.slice(1);
}

export const SUPPORTED_CURRENCIES: ReadonlyArray<{
  code: string;
  libelle: string;
  symbole: string;
}> = [
  ...COURANTES,
  ...AUTRES.map((code) => ({
    code,
    libelle: enMajuscule(noms.of(code) ?? code),
    symbole: code,
  })),
];

export const CURRENCY_CODES: string[] = SUPPORTED_CURRENCIES.map((c) => c.code);

/** Langues dont les pages ont une traduction (shared/i18n/). */
export const LANGUES_SITE = ["fr", "en", "es", "de", "ar", "el"] as const;
export type LangueSite = (typeof LANGUES_SITE)[number];

export function bornerLangue(valeur: unknown): LangueSite {
  return (LANGUES_SITE as readonly string[]).includes(valeur as string)
    ? (valeur as LangueSite)
    : "fr";
}
