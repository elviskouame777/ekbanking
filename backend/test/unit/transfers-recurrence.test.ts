import { describe, it, expect } from "vitest";
import { prochaineDateRecurrence } from "../../src/routes/transfers.js";

/**
 * Régression pour le fix de l'audit du 19/12 (PR #23) :
 *
 *   new Date('2027-01-31').setMonth(+1) rend le 3 mars (février n'a pas
 *   de 31 → overflow sur le mois suivant), puis le code recalculait la
 *   date suivante depuis le 3 mars et le virement de loyer du 31 dérivait
 *   définitivement sur le 3 de chaque mois.
 *
 * Le nouveau helper `ajouterMoisClampe` pose jour=1 avant setMonth et
 * clamp sur min(jour, dernierJourDuMoisCible) — tant que le mois cible
 * a assez de jours, le jour d'origine est préservé.
 */

/** Petit helper : date locale sans ambiguïté UTC/TZ. */
function d(year: number, month1: number, day: number, h = 12, m = 0): Date {
  return new Date(year, month1 - 1, day, h, m, 0, 0);
}
function iso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

describe("prochaineDateRecurrence — MONTHLY", () => {
  it("ne drifte PAS sur un 31 (mois suivant à 28/29/30 jours)", () => {
    // 31 janvier → 28 février (28 étant le dernier jour de février 2027)
    expect(iso(prochaineDateRecurrence(d(2027, 1, 31), "MONTHLY"))).toBe("2027-02-28");
    // 31 mars → 30 avril (avril n'a pas de 31)
    expect(iso(prochaineDateRecurrence(d(2027, 3, 31), "MONTHLY"))).toBe("2027-04-30");
    // 31 mai → 30 juin
    expect(iso(prochaineDateRecurrence(d(2027, 5, 31), "MONTHLY"))).toBe("2027-06-30");
  });

  it("préserve le jour quand le mois suivant est assez long", () => {
    // 15 janvier → 15 février (date courante conservée)
    expect(iso(prochaineDateRecurrence(d(2027, 1, 15), "MONTHLY"))).toBe("2027-02-15");
    // 28 janvier → 28 février (28 tient dans tous les février)
    expect(iso(prochaineDateRecurrence(d(2027, 1, 28), "MONTHLY"))).toBe("2027-02-28");
  });

  it("gère la bascule 29 février sortant d'une bissextile", () => {
    // 29 février 2028 (bissextile) → 29 mars 2028 (mars a 31)
    expect(iso(prochaineDateRecurrence(d(2028, 2, 29), "MONTHLY"))).toBe("2028-03-29");
    // 31 janvier 2028 (bissextile) → 29 février 2028 (clampé sur 29)
    expect(iso(prochaineDateRecurrence(d(2028, 1, 31), "MONTHLY"))).toBe("2028-02-29");
  });

  it("préserve l'heure et les minutes", () => {
    const base = d(2027, 1, 31, 14, 32);
    const prochain = prochaineDateRecurrence(base, "MONTHLY");
    expect(prochain.getHours()).toBe(14);
    expect(prochain.getMinutes()).toBe(32);
  });
});

describe("prochaineDateRecurrence — WEEKLY", () => {
  it("ajoute 7 jours (pas de piège de calendrier à craindre)", () => {
    expect(iso(prochaineDateRecurrence(d(2027, 1, 25), "WEEKLY"))).toBe("2027-02-01");
    expect(iso(prochaineDateRecurrence(d(2027, 2, 28), "WEEKLY"))).toBe("2027-03-07");
  });
});

describe("prochaineDateRecurrence — QUARTERLY", () => {
  it("clamp le 31 sur le dernier jour du mois cible", () => {
    // 31 janvier → 30 avril (avril = J+3 mois, 30 jours)
    expect(iso(prochaineDateRecurrence(d(2027, 1, 31), "QUARTERLY"))).toBe("2027-04-30");
    // 31 août → 30 novembre
    expect(iso(prochaineDateRecurrence(d(2027, 8, 31), "QUARTERLY"))).toBe("2027-11-30");
  });

  it("préserve le jour quand le mois cible est long", () => {
    expect(iso(prochaineDateRecurrence(d(2027, 1, 15), "QUARTERLY"))).toBe("2027-04-15");
  });
});

describe("prochaineDateRecurrence — YEARLY", () => {
  it("clamp le 29 février quand l'année cible n'est pas bissextile", () => {
    // 29 février 2028 (bissextile) → 28 février 2029 (non bissextile)
    expect(iso(prochaineDateRecurrence(d(2028, 2, 29), "YEARLY"))).toBe("2029-02-28");
  });

  it("préserve le jour pour les dates ordinaires", () => {
    expect(iso(prochaineDateRecurrence(d(2027, 7, 15), "YEARLY"))).toBe("2028-07-15");
  });
});
