/**
 * CONTRE-VALEUR D'UN SOLDE.
 *
 * Un compte est tenu dans SA devise, et rien ne le convertit jamais : les
 * écritures du grand livre restent telles qu'elles ont été constatées. La
 * contre-valeur est un CONFORT D'AFFICHAGE — « voilà ce que cela représente
 * dans la devise de la banque » — calculée à la volée, jamais stockée.
 *
 * Le taux est saisi à la main par l'administration (SiteSetting.fxRates) et ne
 * suit aucun marché. C'est pourquoi le montant rendu est accompagné du taux
 * employé : un chiffre converti sans son taux n'est pas vérifiable, et il
 * changerait sous les yeux du client au gré des réglages sans qu'il sache
 * pourquoi.
 */
import { getSiteSetting } from "./siteConfig.js";

export type ContreValeur = {
  /// Devise de référence de la banque (SiteSetting.defaultCurrency).
  devise: string;
  /// Montant converti, arrondi au centime.
  montant: string;
  /// Taux appliqué : 1 <devise> = <taux> <devise du compte>.
  taux: string;
};

/** Table des taux, tolérante : un JSON abîmé ne doit pas casser l'affichage
 *  des soldes — on rend simplement une table vide, donc aucune contre-valeur. */
export function lireTaux(brut: string | null | undefined): Record<string, number> {
  if (!brut) return {};
  try {
    const objet = JSON.parse(brut) as Record<string, unknown>;
    const table: Record<string, number> = {};
    for (const [devise, valeur] of Object.entries(objet)) {
      const taux = Number(valeur);
      // Un taux nul ou négatif produirait une division absurde ou une erreur.
      if (Number.isFinite(taux) && taux > 0) table[devise.toUpperCase()] = taux;
    }
    return table;
  } catch {
    return {};
  }
}

/**
 * Rend la contre-valeur d'un solde, ou null s'il n'y a rien à afficher :
 * compte déjà tenu dans la devise de la banque, ou aucun taux enregistré pour
 * sa devise.
 */
export function contreValeur(
  solde: unknown,
  deviseDuCompte: string,
  deviseBanque: string,
  taux: Record<string, number>,
  /** Devise en laquelle les taux sont exprimés (celle de la plateforme). */
  referenceDesTaux: string = deviseBanque
): ContreValeur | null {
  const devise = deviseDuCompte.toUpperCase();
  const cible = deviseBanque.toUpperCase();
  if (devise === cible) return null;

  const reference = referenceDesTaux.toUpperCase();
  const tauxDe = devise === reference ? 1 : taux[devise];
  const tauxVers = cible === reference ? 1 : taux[cible];
  if (!tauxDe || !tauxVers) return null;

  const montant = Number(solde);
  if (!Number.isFinite(montant)) return null;

  return {
    devise: cible,
    montant: ((montant / tauxDe) * tauxVers).toFixed(2),
    taux: String(Number((tauxDe / tauxVers).toPrecision(8))),
  };
}

/** Version qui va chercher elle-même les réglages de la banque. */
export async function contreValeurDuCompte(solde: unknown, deviseDuCompte: string) {
  const reglages = await getSiteSetting();
  return contreValeur(solde, deviseDuCompte, reglages.defaultCurrency, lireTaux(reglages.fxRates));
}
