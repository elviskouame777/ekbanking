import { describe, it, expect } from "vitest";
import { REGLES } from "../../src/lib/authRateLimit.js";

/**
 * Régression pour la PR « rate-limit par endpoint ».
 *
 * Ces tests vérifient STRUCTURELLEMENT que les règles couvrent bien
 * les routes à risque. Un contributeur qui RETIRE une règle ou ajoute
 * une route sans règle casse ces tests — c'est voulu.
 *
 * Le comportement à chaud (plafond effectivement appliqué, compteur
 * incrémenté, 429 rendu) est éprouvé par le plugin lui-même et ne
 * se teste pas ici sans setup HTTP complet.
 */

function regleQuiCouvre(methode: string, chemin: string) {
  return REGLES.find((r) => r.methode === methode && r.chemin.test(chemin));
}

describe("Règles de rate-limit — routes à coût élevé", () => {
  it("couvre GET /api/client/accounts/:id/statement (PDF relevé)", () => {
    const r = regleQuiCouvre("GET", "/api/client/accounts/ABC-123/statement");
    expect(r?.nom).toBe("documents-client-pdf");
  });

  it("couvre GET /api/client/accounts/:id/iban-certificate", () => {
    const r = regleQuiCouvre("GET", "/api/client/accounts/XYZ/iban-certificate");
    expect(r?.nom).toBe("documents-client-pdf");
  });

  it("couvre GET /api/client/transfers/:id/notice", () => {
    const r = regleQuiCouvre("GET", "/api/client/transfers/t_42/notice");
    expect(r?.nom).toBe("documents-client-pdf");
  });

  it("couvre POST /api/client/documents/:kind (upload chiffré)", () => {
    const r = regleQuiCouvre("POST", "/api/client/documents/id-card-front");
    expect(r?.nom).toBe("upload-documents-client");
  });

  it("couvre GET /api/admin/accounts/:id/statement (relevé admin)", () => {
    const r = regleQuiCouvre("GET", "/api/admin/accounts/A1/statement");
    expect(r?.nom).toBe("exports-admin");
  });

  it("couvre GET /api/admin/users/:id/export (dossier complet admin)", () => {
    const r = regleQuiCouvre("GET", "/api/admin/users/u_7/export");
    expect(r?.nom).toBe("exports-admin");
  });
});

describe("Règles de rate-limit — écritures sensibles", () => {
  it("couvre POST /api/client/transfers (création virement)", () => {
    const r = regleQuiCouvre("POST", "/api/client/transfers");
    expect(r?.nom).toBe("creation-virement");
  });

  it("couvre POST /api/client/beneficiaries (création bénéficiaire)", () => {
    const r = regleQuiCouvre("POST", "/api/client/beneficiaries");
    expect(r?.nom).toBe("creation-beneficiaire");
  });

  it("couvre POST /api/admin/accounts/:id/adjustment (ajustement de solde)", () => {
    const r = regleQuiCouvre("POST", "/api/admin/accounts/acc_1/adjustment");
    expect(r?.nom).toBe("ajustement-solde-admin");
  });
});

describe("Règles de rate-limit — anti-scraping admin", () => {
  it("couvre GET /api/admin/users (liste / recherche clients)", () => {
    const r = regleQuiCouvre("GET", "/api/admin/users");
    expect(r?.nom).toBe("recherche-clients-admin");
  });
});

describe("Invariants de configuration", () => {
  it("toutes les règles authentifiées comptent par utilisateur, pas par IP", () => {
    /* Compter par IP ferait partager un compteur à tous les clients
       d'un même opérateur mobile. Les règles NOUVELLES ajoutées dans
       cette PR sont toutes `portee: "utilisateur"`. Un contributeur
       qui en poserait une en "anonyme" pour une route authentifiée
       casse cette attente — c'est voulu. */
    const nouvelles = new Set([
      "documents-client-pdf",
      "upload-documents-client",
      "creation-virement",
      "creation-beneficiaire",
      "exports-admin",
      "recherche-clients-admin",
      "ajustement-solde-admin",
    ]);
    for (const regle of REGLES) {
      if (nouvelles.has(regle.nom)) {
        expect(regle.portee, `règle ${regle.nom}`).toBe("utilisateur");
      }
    }
  });

  it("les routes qui exfiltrent comptent TOUT (pas 'echecs')", () => {
    /* Une règle 'echecs' remet le seau à zéro sur chaque succès, ce
       qui serait exactement contre-productif pour les routes qui
       coûtent / exfiltrent AU SUCCÈS. Mêmes règles qu'export-donnees. */
    const routesExfiltration = new Set([
      "documents-client-pdf",
      "upload-documents-client",
      "creation-virement",
      "creation-beneficiaire",
      "exports-admin",
      "recherche-clients-admin",
      "ajustement-solde-admin",
    ]);
    for (const regle of REGLES) {
      if (routesExfiltration.has(regle.nom)) {
        expect(regle.comptage, `règle ${regle.nom}`).toBe("tout");
      }
    }
  });

  it("aucun doublon de nom dans la table de règles", () => {
    const noms = REGLES.map((r) => r.nom);
    const uniques = new Set(noms);
    expect(uniques.size).toBe(noms.length);
  });
});
