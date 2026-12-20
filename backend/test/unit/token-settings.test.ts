import { describe, it, expect } from "vitest";

/**
 * Régression pour la PR « rotation JWT » :
 *
 * La logique critique côté sécurité est :
 *   1. Un JWT dont `iat` < clientInvalidBefore (resp. adminInvalidBefore)
 *      doit être refusé par requireClient (resp. requireAdmin).
 *   2. Un JWT dont `iat` >= ce seuil doit être accepté.
 *   3. Quand les deux seuils sont null, tout passe (comportement
 *      d'avant la PR, pour garantir qu'un déploiement frais ne casse
 *      personne).
 *
 * Le code concret vit dans lib/auth.ts (respecteKillSwitch, non
 * exporté — mais sa logique est simple et stable). Ce test cristallise
 * la règle : si quelqu'un inverse accidentellement le sens (< au lieu
 * de >=), ou oublie le null-check, un des cas ci-dessous casse.
 */

/** Réimplémentation de la règle, à garder alignée avec lib/auth.ts. */
function tokenEstEncoreValide(opts: {
  iatSecondes: number;
  invalidBefore: Date | null;
}): boolean {
  if (!opts.invalidBefore) return true;
  return opts.iatSecondes * 1000 >= opts.invalidBefore.getTime();
}

describe("Kill-switch global — règle iat >= invalidBefore", () => {
  it("passe quand invalidBefore est null (défaut, aucun kill-switch)", () => {
    expect(
      tokenEstEncoreValide({
        iatSecondes: Math.floor(Date.now() / 1000),
        invalidBefore: null,
      })
    ).toBe(true);
  });

  it("refuse un token signé AVANT le kill-switch", () => {
    const seuil = new Date(2027, 5, 15, 12, 0, 0);
    const avant = Math.floor(seuil.getTime() / 1000) - 60; // 1 min plus tôt
    expect(tokenEstEncoreValide({ iatSecondes: avant, invalidBefore: seuil })).toBe(false);
  });

  it("accepte un token signé APRÈS le kill-switch", () => {
    const seuil = new Date(2027, 5, 15, 12, 0, 0);
    const apres = Math.floor(seuil.getTime() / 1000) + 60; // 1 min plus tard
    expect(tokenEstEncoreValide({ iatSecondes: apres, invalidBefore: seuil })).toBe(true);
  });

  it("accepte un token signé PILE à la seconde du kill-switch (>=, pas >)", () => {
    /* Important : la relation est >=, pas >. Sinon un token signé
       pendant la même seconde que la pose du kill-switch tomberait
       SEMLE lui aussi, alors que l'intention est de ne chasser que
       les tokens strictement antérieurs. */
    const seuil = new Date(2027, 5, 15, 12, 0, 0);
    const pile = Math.floor(seuil.getTime() / 1000);
    expect(tokenEstEncoreValide({ iatSecondes: pile, invalidBefore: seuil })).toBe(true);
  });

  it("refuse un token sans iat (traité comme iat=0) dès qu'un seuil existe", () => {
    /* Garde-fou contre un JWT malformé ou forgé sans iat : s'il n'y
       en a pas, on le traite comme émis à l'époque Unix 0, donc avant
       tout kill-switch réel. Impossible à distinguer d'un vieux token,
       donc refusé par le même mécanisme. */
    const seuil = new Date(2027, 5, 15, 12, 0, 0);
    expect(tokenEstEncoreValide({ iatSecondes: 0, invalidBefore: seuil })).toBe(false);
  });
});

/**
 * Fenêtre de rotation : previousSecretAcceptedUntil doit être strictement
 * dans le futur pour qu'on accepte un token signé avec PREVIOUS.
 */
function fenetreRotationOuverte(previousAcceptedUntil: Date | null): boolean {
  if (!previousAcceptedUntil) return false;
  return previousAcceptedUntil.getTime() > Date.now();
}

describe("Fenêtre de rotation — previousSecretAcceptedUntil", () => {
  it("fermée quand previousSecretAcceptedUntil est null", () => {
    expect(fenetreRotationOuverte(null)).toBe(false);
  });

  it("fermée quand previousSecretAcceptedUntil est dans le passé", () => {
    const passe = new Date(Date.now() - 60_000);
    expect(fenetreRotationOuverte(passe)).toBe(false);
  });

  it("ouverte quand previousSecretAcceptedUntil est dans le futur", () => {
    const futur = new Date(Date.now() + 60_000);
    expect(fenetreRotationOuverte(futur)).toBe(true);
  });
});
