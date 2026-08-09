import { isValidIban, normalizeIban } from "./iban.js";

/**
 * COORDONNÉES BANCAIRES PAR PAYS — quel canal, quels champs, quelles clés.
 * ─────────────────────────────────────────────────────────────────────────────
 * Le client choisit un PAYS ; le canal (SEPA, SWIFT, norme locale) en est
 * DÉDUIT ICI, au serveur, une fois pour toutes. Le navigateur ne fait que
 * peindre les champs correspondants : il ne décide de rien.
 *
 * ⚠️ CE MODULE NE RÉÉCRIT PAS lib/iban.ts. Il l'importe. La validation d'IBAN
 * (structure + clé mod-97) reste écrite à un seul endroit.
 *
 * ⚠️ NE PAS CONFONDRE avec SUPPORTED_IBAN_COUNTRIES (lib/iban.ts). Cette
 * liste-là est celle des pays où la banque sait FABRIQUER son propre IBAN ;
 * celle d'ici est celle des pays où un CLIENT peut envoyer de l'argent. Les
 * deux n'ont ni le même sens ni la même portée : les mélanger permettrait à un
 * administrateur de choisir « États-Unis » comme pays d'IBAN de la banque et de
 * générer un IBAN américain, qui n'existe pas.
 *
 * ── CE QUI EST RÉELLEMENT VÉRIFIABLE, ET CE QUI NE L'EST PAS ────────────────
 * Une coordonnée bancaire n'est pas un mot de passe : on peut souvent détecter
 * une faute de frappe AVANT l'envoi, grâce à une clé de contrôle. Mais toutes
 * n'en portent pas, et prétendre le contraire serait mentir au client.
 *
 *   • IBAN            → clé mod-97 RÉELLE. Une faute de frappe est refusée.
 *   • Routing ABA (US)→ clé RÉELLE (somme pondérée 3-7-1, modulo 10).
 *                       Une faute de frappe est refusée.
 *   • Transit (CA)    → AUCUNE clé de contrôle. Seule sa FORME (5 chiffres) est
 *                       vérifiable. On le DIT au client plutôt que d'afficher
 *                       un « vérifié » qui ne vérifie rien.
 *   • Institution (CA)→ 3 chiffres, forme seulement.
 *   • BIC/SWIFT       → format normalisé (8 ou 11 caractères), pas de clé.
 *   • Numéro de compte→ forme seulement, partout dans le monde.
 */

// ─────────────────────────────────────────────────────────────
// Canaux
// ─────────────────────────────────────────────────────────────

export type CanalVirement = "SEPA" | "SWIFT" | "LOCAL_CA" | "LOCAL_US";

export const CANAUX: Record<
  CanalVirement,
  { code: CanalVirement; libelle: string; description: string }
> = {
  SEPA: {
    code: "SEPA",
    libelle: "Virement SEPA",
    description:
      "Espace unique de paiement en euros : le bénéficiaire est identifié par son IBAN. Le BIC est facultatif.",
  },
  SWIFT: {
    code: "SWIFT",
    libelle: "Virement SWIFT international",
    description:
      "Hors zone SEPA : le BIC de la banque du bénéficiaire est indispensable pour acheminer l'ordre.",
  },
  LOCAL_CA: {
    code: "LOCAL_CA",
    libelle: "Virement Canada (norme locale)",
    description:
      "Le Canada n'utilise pas l'IBAN : numéro de transit (5 chiffres), numéro d'institution (3 chiffres) et numéro de compte.",
  },
  LOCAL_US: {
    code: "LOCAL_US",
    libelle: "Virement États-Unis (norme locale)",
    description:
      "Les États-Unis n'utilisent pas l'IBAN : routing number ABA (9 chiffres) et numéro de compte.",
  },
};

export function libelleCanal(canal: string | null | undefined): string | null {
  if (!canal) return null;
  const entree = CANAUX[canal as CanalVirement];
  return entree ? entree.libelle : canal;
}

// ─────────────────────────────────────────────────────────────
// Table des pays
// ─────────────────────────────────────────────────────────────

/**
 * Zone SEPA. Elle NE SE DÉDUIT PAS de la liste des pays à IBAN : la Côte
 * d'Ivoire, le Sénégal, le Maroc, la Tunisie ou l'Algérie ont des IBAN sans
 * appartenir à SEPA, tandis que la Suisse, la Norvège, l'Islande, Monaco ou le
 * Royaume-Uni en font partie sans être dans l'Union européenne. La liste est
 * donc EXPLICITE.
 */
const PAYS_SEPA: Array<[string, string]> = [
  ["AD", "Andorre"],
  ["AT", "Autriche"],
  ["BE", "Belgique"],
  ["BG", "Bulgarie"],
  ["CH", "Suisse"],
  ["CY", "Chypre"],
  ["CZ", "Tchéquie"],
  ["DE", "Allemagne"],
  ["DK", "Danemark"],
  ["EE", "Estonie"],
  ["ES", "Espagne"],
  ["FI", "Finlande"],
  ["FR", "France"],
  ["GB", "Royaume-Uni"],
  ["GI", "Gibraltar"],
  ["GR", "Grèce"],
  ["HR", "Croatie"],
  ["HU", "Hongrie"],
  ["IE", "Irlande"],
  ["IS", "Islande"],
  ["IT", "Italie"],
  ["LI", "Liechtenstein"],
  ["LT", "Lituanie"],
  ["LU", "Luxembourg"],
  ["LV", "Lettonie"],
  ["MC", "Monaco"],
  ["MT", "Malte"],
  ["NL", "Pays-Bas"],
  ["NO", "Norvège"],
  ["PL", "Pologne"],
  ["PT", "Portugal"],
  ["RO", "Roumanie"],
  ["SE", "Suède"],
  ["SI", "Slovénie"],
  ["SK", "Slovaquie"],
  ["SM", "Saint-Marin"],
  ["VA", "Vatican"],
];

/** Pays à norme locale : ni IBAN, ni SEPA. */
const PAYS_LOCAUX: Array<[string, string, CanalVirement]> = [
  ["CA", "Canada", "LOCAL_CA"],
  ["US", "États-Unis", "LOCAL_US"],
];

/** Reste du monde : virement SWIFT international. */
const PAYS_SWIFT: Array<[string, string]> = [
  ["AE", "Émirats arabes unis"],
  ["AR", "Argentine"],
  ["AU", "Australie"],
  ["BF", "Burkina Faso"],
  ["BJ", "Bénin"],
  ["BR", "Brésil"],
  ["CD", "Congo (Rép. dém.)"],
  ["CF", "République centrafricaine"],
  ["CG", "Congo"],
  ["CI", "Côte d'Ivoire"],
  ["CL", "Chili"],
  ["CM", "Cameroun"],
  ["CN", "Chine"],
  ["CO", "Colombie"],
  ["DO", "République dominicaine"],
  ["DZ", "Algérie"],
  ["EG", "Égypte"],
  ["GA", "Gabon"],
  ["GH", "Ghana"],
  ["GN", "Guinée"],
  ["HK", "Hong Kong"],
  ["HT", "Haïti"],
  ["ID", "Indonésie"],
  ["IL", "Israël"],
  ["IN", "Inde"],
  ["JP", "Japon"],
  ["KE", "Kenya"],
  ["KR", "Corée du Sud"],
  ["KW", "Koweït"],
  ["LB", "Liban"],
  ["MA", "Maroc"],
  ["MG", "Madagascar"],
  ["ML", "Mali"],
  ["MR", "Mauritanie"],
  ["MU", "Maurice"],
  ["MX", "Mexique"],
  ["MY", "Malaisie"],
  ["NE", "Niger"],
  ["NG", "Nigeria"],
  ["NZ", "Nouvelle-Zélande"],
  ["PE", "Pérou"],
  ["PH", "Philippines"],
  ["QA", "Qatar"],
  ["SA", "Arabie saoudite"],
  ["SG", "Singapour"],
  ["SN", "Sénégal"],
  ["TD", "Tchad"],
  ["TG", "Togo"],
  ["TH", "Thaïlande"],
  ["TN", "Tunisie"],
  ["TR", "Turquie"],
  ["VN", "Viêt Nam"],
  ["ZA", "Afrique du Sud"],
];

export interface PaysBeneficiaire {
  /** ISO 3166-1 alpha-2, en majuscules. */
  code: string;
  nom: string;
  canal: CanalVirement;
}

/** Table complète, triée par nom français (l'ordre d'affichage du sélecteur). */
export const PAYS_BENEFICIAIRES: PaysBeneficiaire[] = [
  ...PAYS_SEPA.map(([code, nom]) => ({ code, nom, canal: "SEPA" as CanalVirement })),
  ...PAYS_LOCAUX.map(([code, nom, canal]) => ({ code, nom, canal })),
  ...PAYS_SWIFT.map(([code, nom]) => ({ code, nom, canal: "SWIFT" as CanalVirement })),
].sort((a, b) => a.nom.localeCompare(b.nom, "fr"));

const INDEX_PAYS = new Map<string, PaysBeneficiaire>(
  PAYS_BENEFICIAIRES.map((p) => [p.code, p])
);

export function normaliserPays(code: string | null | undefined): string | null {
  if (!code) return null;
  const brut = String(code).trim().toUpperCase();
  return /^[A-Z]{2}$/.test(brut) ? brut : null;
}

export function paysBeneficiaire(code: string | null | undefined): PaysBeneficiaire | null {
  const brut = normaliserPays(code);
  return brut ? (INDEX_PAYS.get(brut) ?? null) : null;
}

/** Nom français du pays, ou le code lui-même si la table ne le connaît pas. */
export function nomDuPays(code: string | null | undefined): string | null {
  const brut = normaliserPays(code);
  if (!brut) return null;
  return INDEX_PAYS.get(brut)?.nom ?? brut;
}

/** Canal DÉDUIT du pays. null si le pays n'est pas dans la table. */
export function canalDuPays(code: string | null | undefined): CanalVirement | null {
  return paysBeneficiaire(code)?.canal ?? null;
}

// ─────────────────────────────────────────────────────────────
// Contrôles de forme et clés de contrôle
// ─────────────────────────────────────────────────────────────

/** Ne garde que les chiffres (l'utilisateur colle souvent des espaces ou des tirets). */
function chiffres(valeur: string): string {
  return valeur.replace(/[^0-9]/g, "");
}

/**
 * Routing number ABA (États-Unis) — CLÉ DE CONTRÔLE RÉELLE.
 *
 * Somme pondérée 3-7-1 sur les neuf chiffres :
 *   3(d1+d4+d7) + 7(d2+d5+d8) + 1(d3+d6+d9) ≡ 0 (mod 10)
 *
 * Une faute de frappe isolée casse toujours cette congruence : elle est donc
 * refusée AVANT l'envoi, exactement comme un IBAN dont la clé mod-97 est fausse.
 */
export function estRoutingAbaValide(valeur: string | null | undefined): boolean {
  if (!valeur) return false;
  const n = chiffres(String(valeur));
  if (!/^[0-9]{9}$/.test(n)) return false;
  const somme =
    3 * (Number(n[0]) + Number(n[3]) + Number(n[6])) +
    7 * (Number(n[1]) + Number(n[4]) + Number(n[7])) +
    1 * (Number(n[2]) + Number(n[5]) + Number(n[8]));
  return somme % 10 === 0;
}

export function normaliserRoutingAba(valeur: string): string {
  return chiffres(valeur);
}

/**
 * Numéro de transit canadien : CINQ chiffres, et RIEN D'AUTRE de vérifiable.
 * Il ne porte AUCUNE clé de contrôle : contrairement à l'IBAN et au routing
 * américain, une faute de frappe qui reste à cinq chiffres ne peut pas être
 * détectée ici. Le message affiché au client le dit en toutes lettres.
 */
export function estTransitCanadienValide(valeur: string | null | undefined): boolean {
  return !!valeur && /^[0-9]{5}$/.test(chiffres(String(valeur)));
}

/** Numéro d'institution canadien : trois chiffres. Pas de clé de contrôle non plus. */
export function estInstitutionCanadienneValide(valeur: string | null | undefined): boolean {
  return !!valeur && /^[0-9]{3}$/.test(chiffres(String(valeur)));
}

/** BIC / code SWIFT : 8 ou 11 caractères. Format normalisé (ISO 9362), pas de clé. */
export function estBicValide(valeur: string | null | undefined): boolean {
  if (!valeur) return false;
  const brut = String(valeur).replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(brut);
}

export function normaliserBic(valeur: string): string {
  return valeur.replace(/[\s-]/g, "").toUpperCase();
}

/** Numéro de compte étranger : chiffres et lettres, 4 à 34 caractères. Forme seule. */
export function normaliserNumeroCompteEtranger(valeur: string): string {
  return valeur.replace(/[\s-]/g, "").toUpperCase();
}

export function estNumeroCompteEtrangerValide(valeur: string | null | undefined): boolean {
  if (!valeur) return false;
  return /^[A-Z0-9]{4,34}$/.test(normaliserNumeroCompteEtranger(String(valeur)));
}

/**
 * Réduit une coordonnée à ses quatre derniers caractères.
 *
 * Même règle que ibanMasque (lib/telegram.ts) et pour la même raison : un
 * routing number accompagné d'un numéro de compte forme une coordonnée bancaire
 * COMPLÈTE. Elle ne doit pas sortir de la banque dans une alerte Telegram.
 */
export function coordonneeMasquee(valeur: string | null | undefined): string | null {
  if (!valeur) return null;
  const brut = String(valeur).replace(/\s+/g, "");
  if (brut.length <= 4) return "••••";
  return `•••• ${brut.slice(-4)}`;
}

// ─────────────────────────────────────────────────────────────
// Validation d'un jeu de coordonnées
// ─────────────────────────────────────────────────────────────

/** Ce que la page envoie (tout est optionnel : le canal décide de l'obligatoire). */
export interface CoordonneesSaisies {
  country?: string | null;
  iban?: string | null;
  bic?: string | null;
  bankName?: string | null;
  transitNumber?: string | null;
  institutionNumber?: string | null;
  routingNumber?: string | null;
  foreignAccountNumber?: string | null;
}

/** Ce qui part en base, normalisé. Tout champ hors canal est remis à null. */
export interface CoordonneesValidees {
  country: string;
  channel: CanalVirement;
  iban: string | null;
  bic: string | null;
  bankName: string | null;
  transitNumber: string | null;
  institutionNumber: string | null;
  routingNumber: string | null;
  foreignAccountNumber: string | null;
}

export type ResultatCoordonnees =
  | { ok: true; valeur: CoordonneesValidees }
  | { ok: false; erreur: string; champ?: string };

function texte(valeur: string | null | undefined): string | null {
  if (valeur === null || valeur === undefined) return null;
  const brut = String(valeur).trim();
  return brut ? brut : null;
}

/**
 * Valide les coordonnées d'un bénéficiaire EXTERNE en fonction de son pays.
 *
 * Les champs qui n'appartiennent pas au canal retenu sont ÉCARTÉS (mis à null)
 * plutôt que refusés : un client qui a rempli un IBAN puis changé de pays pour
 * les États-Unis ne doit pas se voir refuser sa saisie à cause d'un champ
 * devenu invisible à l'écran.
 */
export function validerCoordonnees(saisie: CoordonneesSaisies): ResultatCoordonnees {
  const code = normaliserPays(saisie.country);
  if (!code) {
    return { ok: false, erreur: "Choisissez le pays du bénéficiaire.", champ: "country" };
  }
  const pays = INDEX_PAYS.get(code);
  if (!pays) {
    return {
      ok: false,
      erreur:
        "Ce pays n'est pas pris en charge pour les virements. Contactez votre conseiller pour l'ajouter.",
      champ: "country",
    };
  }

  const bankName = texte(saisie.bankName);
  const base = {
    country: pays.code,
    channel: pays.canal,
    iban: null,
    bic: null,
    bankName,
    transitNumber: null,
    institutionNumber: null,
    routingNumber: null,
    foreignAccountNumber: null,
  } satisfies CoordonneesValidees;

  const ibanSaisi = texte(saisie.iban);
  const bicSaisi = texte(saisie.bic);

  if (bicSaisi && !estBicValide(bicSaisi)) {
    return {
      ok: false,
      erreur:
        "Le BIC (code SWIFT) doit compter 8 ou 11 caractères : six lettres, puis deux caractères, puis trois caractères facultatifs.",
      champ: "bic",
    };
  }

  // ── Zone SEPA : IBAN obligatoire, BIC facultatif ────────────────────
  if (pays.canal === "SEPA") {
    if (!ibanSaisi) {
      return {
        ok: false,
        erreur: `L'IBAN est obligatoire pour un virement SEPA vers ${pays.nom}.`,
        champ: "iban",
      };
    }
    if (!isValidIban(ibanSaisi)) {
      return {
        ok: false,
        erreur: "IBAN invalide (clé de contrôle incorrecte). Vérifiez votre saisie.",
        champ: "iban",
      };
    }
    const iban = normalizeIban(ibanSaisi);
    // Le pays choisi et le pays de l'IBAN doivent concorder : sinon l'ordre
    // partirait sur un canal déduit d'un pays qui n'est pas celui du compte.
    if (iban.slice(0, 2) !== pays.code) {
      const paysIban = INDEX_PAYS.get(iban.slice(0, 2));
      return {
        ok: false,
        erreur: `Cet IBAN est un IBAN ${paysIban ? paysIban.nom : iban.slice(0, 2)}, alors que le pays choisi est ${pays.nom}. Corrigez l'un ou l'autre.`,
        champ: "iban",
      };
    }
    return { ok: true, valeur: { ...base, iban, bic: bicSaisi ? normaliserBic(bicSaisi) : null } };
  }

  // ── Canada : transit + institution + numéro de compte ───────────────
  if (pays.canal === "LOCAL_CA") {
    const transit = texte(saisie.transitNumber);
    const institution = texte(saisie.institutionNumber);
    const compte = texte(saisie.foreignAccountNumber);
    if (!estTransitCanadienValide(transit)) {
      return {
        ok: false,
        erreur:
          "Le numéro de transit canadien compte exactement 5 chiffres. Il ne porte aucune clé de contrôle : seule sa forme peut être vérifiée, relisez-le sur le document de la banque.",
        champ: "transitNumber",
      };
    }
    if (!estInstitutionCanadienneValide(institution)) {
      return {
        ok: false,
        erreur: "Le numéro d'institution canadien compte exactement 3 chiffres.",
        champ: "institutionNumber",
      };
    }
    if (!estNumeroCompteEtrangerValide(compte)) {
      return {
        ok: false,
        erreur: "Le numéro de compte canadien compte de 4 à 34 caractères (chiffres ou lettres).",
        champ: "foreignAccountNumber",
      };
    }
    return {
      ok: true,
      valeur: {
        ...base,
        transitNumber: chiffres(transit!),
        institutionNumber: chiffres(institution!),
        foreignAccountNumber: normaliserNumeroCompteEtranger(compte!),
      },
    };
  }

  // ── États-Unis : routing ABA (clé 3-7-1) + numéro de compte ─────────
  if (pays.canal === "LOCAL_US") {
    const routing = texte(saisie.routingNumber);
    const compte = texte(saisie.foreignAccountNumber);
    if (!routing || !/^[0-9]{9}$/.test(chiffres(routing))) {
      return {
        ok: false,
        erreur: "Le routing number ABA compte exactement 9 chiffres.",
        champ: "routingNumber",
      };
    }
    if (!estRoutingAbaValide(routing)) {
      return {
        ok: false,
        erreur:
          "Routing number refusé : sa clé de contrôle (somme pondérée 3-7-1) est fausse. Il y a une faute de frappe — l'ordre n'a pas été enregistré.",
        champ: "routingNumber",
      };
    }
    if (!estNumeroCompteEtrangerValide(compte)) {
      return {
        ok: false,
        erreur: "Le numéro de compte américain compte de 4 à 34 caractères (chiffres ou lettres).",
        champ: "foreignAccountNumber",
      };
    }
    return {
      ok: true,
      valeur: {
        ...base,
        routingNumber: normaliserRoutingAba(routing),
        foreignAccountNumber: normaliserNumeroCompteEtranger(compte!),
      },
    };
  }

  // ── Reste du monde : SWIFT ──────────────────────────────────────────
  if (!bicSaisi) {
    return {
      ok: false,
      erreur: `Le BIC (code SWIFT) de la banque du bénéficiaire est obligatoire pour un virement international vers ${pays.nom}.`,
      champ: "bic",
    };
  }
  const compteSwift = texte(saisie.foreignAccountNumber);
  if (ibanSaisi) {
    if (!isValidIban(ibanSaisi)) {
      return {
        ok: false,
        erreur: "IBAN invalide (clé de contrôle incorrecte). Vérifiez votre saisie.",
        champ: "iban",
      };
    }
    return {
      ok: true,
      valeur: {
        ...base,
        iban: normalizeIban(ibanSaisi),
        bic: normaliserBic(bicSaisi),
        foreignAccountNumber: null,
      },
    };
  }
  if (!estNumeroCompteEtrangerValide(compteSwift)) {
    return {
      ok: false,
      erreur: `Indiquez l'IBAN du bénéficiaire ou, si ${pays.nom} n'utilise pas l'IBAN, son numéro de compte (4 à 34 caractères).`,
      champ: "foreignAccountNumber",
    };
  }
  return {
    ok: true,
    valeur: {
      ...base,
      bic: normaliserBic(bicSaisi),
      foreignAccountNumber: normaliserNumeroCompteEtranger(compteSwift!),
    },
  };
}

/**
 * Résumé lisible d'un jeu de coordonnées, pour l'affichage administrateur.
 * Ne masque RIEN : cette chaîne ne sort pas de la banque (contrairement aux
 * alertes Telegram, qui passent par coordonneeMasquee).
 */
export function resumeCoordonnees(c: {
  channel?: string | null;
  iban?: string | null;
  bic?: string | null;
  transitNumber?: string | null;
  institutionNumber?: string | null;
  routingNumber?: string | null;
  foreignAccountNumber?: string | null;
}): string | null {
  if (c.channel === "LOCAL_CA" && c.transitNumber) {
    return `Transit ${c.transitNumber} · Institution ${c.institutionNumber ?? "—"} · Compte ${c.foreignAccountNumber ?? "—"}`;
  }
  if (c.channel === "LOCAL_US" && c.routingNumber) {
    return `Routing ABA ${c.routingNumber} · Compte ${c.foreignAccountNumber ?? "—"}`;
  }
  if (c.iban) return c.bic ? `${c.iban} · BIC ${c.bic}` : c.iban;
  if (c.foreignAccountNumber) {
    return c.bic ? `Compte ${c.foreignAccountNumber} · BIC ${c.bic}` : `Compte ${c.foreignAccountNumber}`;
  }
  if (c.bic) return `BIC ${c.bic}`;
  return null;
}
