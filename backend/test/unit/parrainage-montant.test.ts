import { describe, it, expect } from "vitest";
import {
  montantPrime,
  PRIMES_PAR_DEVISE,
  PRIME_FALLBACK,
} from "../../src/lib/schedulerParrainage.js";

/**
 * Régression pour le fix de l'audit (PR #23) :
 *
 *   Avant le fix, PRIME_UNITES_MAJEURES = 5000 était crédité quelle que
 *   soit la devise du compte parrain. Un parrain EUR recevait 5000 EUR
 *   (≈ 3,28 M XOF) au lieu des ~7,60 EUR prévus. Ce test gèle les
 *   montants de la table et vérifie qu'ils restent dans un ordre de
 *   grandeur raisonnable autour de 7–11 unités de la devise pour les
 *   devises « fortes » (EUR/USD/GBP/CAD/CHF).
 */

describe("montantPrime — par devise", () => {
  it("rend la valeur de la table pour chaque devise listée", () => {
    for (const [devise, attendu] of Object.entries(PRIMES_PAR_DEVISE)) {
      expect(montantPrime(devise)).toBe(attendu);
    }
  });

  it("retombe sur PRIME_FALLBACK pour une devise inconnue", () => {
    expect(montantPrime("ZZZ")).toBe(PRIME_FALLBACK);
    expect(montantPrime("")).toBe(PRIME_FALLBACK);
  });

  it("borne les montants des devises fortes à une plage raisonnable", () => {
    /* Détecte un retour accidentel à 5000 (bug corrigé) pour EUR/USD/GBP/
       CAD/CHF — valeurs fortes où 5000 serait catastrophique. On laisse
       de la marge si la table est ajustée à la hausse (ex. +50 %), mais
       pas au-delà. */
    for (const devise of ["EUR", "USD", "GBP", "CAD", "CHF"] as const) {
      const v = montantPrime(devise);
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThanOrEqual(50);
    }
  });

  it("garde une valeur plus élevée pour les devises faibles (XOF/XAF)", () => {
    /* XOF/XAF ≈ 655 pour 1 EUR : une prime équivalente à ~8 EUR vaut
       ~5000 XOF, cohérent avec la table. On vérifie juste que ces deux
       devises donnent un montant SUPÉRIEUR aux devises fortes. */
    const seuilDeviseForte = Math.max(
      montantPrime("EUR"),
      montantPrime("USD")
    );
    expect(montantPrime("XOF")).toBeGreaterThan(seuilDeviseForte);
    expect(montantPrime("XAF")).toBeGreaterThan(seuilDeviseForte);
  });
});
