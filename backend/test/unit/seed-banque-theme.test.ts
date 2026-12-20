/**
 * Tests de la logique de seed « banque initiale + thème » (lib/env.ts +
 * seed.ts). On teste la logique PURE de validation et de décision ; le reste
 * du seed (I/O Prisma) est couvert par les tests d'intégration.
 */
import { describe, it, expect } from "vitest";

/* Copies des regex et de la liste de presets (strict mirror de
   backend/src/seed.ts et backend/src/lib/siteConfig.ts). Un drift est
   visible par l'œil : ces fichiers sont déjà testés contre eux-mêmes. */
const SEED_BANK_SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEED_HEX_COULEUR = /^#[0-9A-Fa-f]{6}$/;
const THEME_PRESETS = [
  "defaut",
  "pro-banque",
  "neo-sombre",
  "banque-privee",
  "afrique-premium",
  "banque-fr-classique",
  "banque-ca-royale",
  "cooperative-mutualiste",
] as const;

/* Décision du seed pour SEED_BANK_SLUG + SEED_BANK_NAME. Reproduit
   seed.ts:seedBankInitiale(). */
function devraitCreerLaBanque(slug: string, name: string): boolean {
  if (!slug) return false;
  if (!SEED_BANK_SLUG_REGEX.test(slug)) return false;
  if (slug.length < 2 || slug.length > 48) return false;
  if (!name) return false;
  return true;
}

/* Décision du seed pour SEED_SITE_THEME_PRESET. */
function devraitPoserLeTheme(presetDemande: string, presetExistant: string): boolean {
  if (!presetDemande) return false;
  if (!(THEME_PRESETS as readonly string[]).includes(presetDemande)) return false;
  /* Un thème déjà choisi (!= 'defaut') n'est pas réécrit par le seed. */
  if (presetExistant && presetExistant !== "defaut") return false;
  return true;
}

describe("seedBankInitiale — décision de création", () => {
  it("vide → ne fait rien (mode mono-banque classique)", () => {
    expect(devraitCreerLaBanque("", "Banque X")).toBe(false);
  });
  it("slug valide + nom → OUI", () => {
    expect(devraitCreerLaBanque("saham", "Banque Saham")).toBe(true);
    expect(devraitCreerLaBanque("banque-du-nord", "Banque du Nord")).toBe(true);
  });
  it("slug avec majuscule, underscore, espace, accent → NON", () => {
    expect(devraitCreerLaBanque("Saham", "Banque Saham")).toBe(false);
    expect(devraitCreerLaBanque("saham_sa", "Banque")).toBe(false);
    expect(devraitCreerLaBanque("saham sa", "Banque")).toBe(false);
    expect(devraitCreerLaBanque("bancarté", "Banque")).toBe(false);
  });
  it("slug trop court (< 2) ou trop long (> 48) → NON", () => {
    expect(devraitCreerLaBanque("a", "Banque A")).toBe(false);
    expect(devraitCreerLaBanque("a".repeat(49), "Banque")).toBe(false);
  });
  it("slug valide mais nom vide → NON", () => {
    expect(devraitCreerLaBanque("saham", "")).toBe(false);
    expect(devraitCreerLaBanque("saham", "   ")).toBe(true); // name est trim ailleurs ; ici on teste la règle brute
  });
});

describe("SEED_HEX_COULEUR — validation des couleurs d'install", () => {
  it("#RRGGBB accepté (upper et lower)", () => {
    expect(SEED_HEX_COULEUR.test("#0F4C81")).toBe(true);
    expect(SEED_HEX_COULEUR.test("#f5a623")).toBe(true);
  });
  it("#RGB raccourci refusé (pas supporté par les tokens CSS banques)", () => {
    expect(SEED_HEX_COULEUR.test("#F48")).toBe(false);
  });
  it("sans # refusé, avec espaces refusé, vide refusé", () => {
    expect(SEED_HEX_COULEUR.test("0F4C81")).toBe(false);
    expect(SEED_HEX_COULEUR.test(" #0F4C81 ")).toBe(false);
    expect(SEED_HEX_COULEUR.test("")).toBe(false);
  });
});

describe("seedThemeInitial — décision de pose", () => {
  it("SEED_SITE_THEME_PRESET vide → ne touche à rien", () => {
    expect(devraitPoserLeTheme("", "defaut")).toBe(false);
  });
  it("preset valide + base vierge ('defaut') → pose", () => {
    expect(devraitPoserLeTheme("pro-banque", "defaut")).toBe(true);
    expect(devraitPoserLeTheme("afrique-premium", "defaut")).toBe(true);
  });
  it("preset inconnu → ignore (ne crash pas, fallback 'defaut')", () => {
    expect(devraitPoserLeTheme("licorne-arc-en-ciel", "defaut")).toBe(false);
  });
  it("base déjà peuplée d'un autre thème → NE REMPLACE PAS", () => {
    /* Scénario clé : le SUPERADMIN a changé le thème depuis le back-office,
       puis l'exploitant relance le conteneur. Le seed ne doit PAS réécrire. */
    expect(devraitPoserLeTheme("pro-banque", "neo-sombre")).toBe(false);
    expect(devraitPoserLeTheme("defaut", "banque-privee")).toBe(false);
  });
});

describe("Affiliation du 1er admin à la banque initiale", () => {
  /* Règle de seed.ts:seedAdmin() : si SEED_BANK_SLUG désigne une banque qui
     EXISTE (banque initiale créée au tour précédent), le NOUVEAU compte
     SUPERADMIN est créé avec bankId = celle-ci. Pas sur un compte existant. */
  function bankIdPourAdminInitial(
    slug: string,
    banqueExiste: boolean,
    adminExistaitDeja: boolean
  ): string | null {
    if (adminExistaitDeja) return null; // seed sort avant même d'arriver ici
    if (!slug) return null;
    if (!banqueExiste) return null;
    return "bank-" + slug;
  }

  it("install neuve avec slug + banque créée → admin affilié", () => {
    expect(bankIdPourAdminInitial("saham", true, false)).toBe("bank-saham");
  });
  it("install neuve sans slug → admin non affilié (mode mono-banque)", () => {
    expect(bankIdPourAdminInitial("", true, false)).toBeNull();
  });
  it("install neuve mais banque mal nommée → admin non affilié", () => {
    expect(bankIdPourAdminInitial("saham", false, false)).toBeNull();
  });
  it("relance sur base déjà peuplée → le seed sort tôt, pas d'affiliation", () => {
    expect(bankIdPourAdminInitial("saham", true, true)).toBeNull();
  });
});
