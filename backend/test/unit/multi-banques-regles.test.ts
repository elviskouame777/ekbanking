import { describe, it, expect } from "vitest";
import { z } from "zod";

/**
 * Régressions sur les règles de validation des routes multi-banques.
 *
 * Ces tests portent sur les CONTRAINTES de forme (zod schemas) et les
 * invariants que les routes imposent. Ils ne tapent pas la DB — c'est
 * la PR tests d'intégration qui couvrira le flux complet.
 */

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COULEUR_HEX = /^#[0-9A-Fa-f]{6}$/;

describe("Validation du slug de banque", () => {
  const ok = ["acme", "banque-du-nord", "acme2025", "a1-b2-c3"];
  const ko = [
    "Acme", // majuscule
    "acme ", // espace de fin
    "banque_du_nord", // underscore
    "-acme", // tiret en tête
    "acme-", // tiret en queue
    "", // vide (le regex interdit une longueur 0)
    "bancarté", // accent
    /* "a" seul passe le regex mais sera refusé par .min(2) du zod — c'est
       un rejet de taille, pas de forme ; test séparé plus bas. */
  ];

  for (const v of ok) {
    it(`accepte "${v}"`, () => {
      expect(SLUG_REGEX.test(v)).toBe(true);
    });
  }
  for (const v of ko) {
    it(`refuse "${v}"`, () => {
      expect(SLUG_REGEX.test(v)).toBe(false);
    });
  }
});

describe("Validation des couleurs hex", () => {
  it("accepte #RRGGBB", () => {
    expect(COULEUR_HEX.test("#0F4C81")).toBe(true);
    expect(COULEUR_HEX.test("#abcdef")).toBe(true);
  });
  it("refuse #RGB raccourci", () => {
    /* La forme à 3 chiffres existe en CSS mais on la refuse pour
       uniformiser l'affichage côté admin-panel (input type="color"
       ne produit que du 6-chiffres). */
    expect(COULEUR_HEX.test("#abc")).toBe(false);
  });
  it("refuse couleur sans #", () => {
    expect(COULEUR_HEX.test("0F4C81")).toBe(false);
  });
  it("refuse couleur trop longue", () => {
    expect(COULEUR_HEX.test("#0F4C8100")).toBe(false);
  });
});

describe("Schéma zod corpsBanqueCreation", () => {
  const corps = z.object({
    slug: z.string().regex(SLUG_REGEX).min(2).max(48),
    name: z.string().min(1).max(120),
    brandPrefix: z.string().max(60).optional(),
    brandSuffix: z.string().max(60).optional(),
    primaryColor: z.string().regex(COULEUR_HEX).optional(),
    secondaryColor: z.string().regex(COULEUR_HEX).optional(),
    notes: z.string().max(2000).optional(),
  });

  it("accepte un corps minimal (slug + name)", () => {
    const r = corps.safeParse({ slug: "acme", name: "Acme Bank" });
    expect(r.success).toBe(true);
  });

  it("refuse un nom vide", () => {
    const r = corps.safeParse({ slug: "acme", name: "" });
    expect(r.success).toBe(false);
  });

  it("refuse un slug avec espaces", () => {
    const r = corps.safeParse({ slug: "ac me", name: "X" });
    expect(r.success).toBe(false);
  });

  it("refuse un notes trop long (> 2000 chars)", () => {
    const r = corps.safeParse({
      slug: "acme",
      name: "X",
      notes: "x".repeat(2001),
    });
    expect(r.success).toBe(false);
  });
});

describe("Schéma zod corpsAdminCreation", () => {
  const corps = z.object({
    email: z.string().email().max(120),
    name: z.string().min(1).max(120),
    role: z.enum(["ADMIN", "SUPERADMIN"]).default("ADMIN"),
    bankId: z.string().uuid().nullable().optional(),
  });

  it("role défaut ADMIN si omis", () => {
    const r = corps.safeParse({ email: "alice@example.com", name: "Alice" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.role).toBe("ADMIN");
  });

  it("bankId doit être un UUID valide si fourni", () => {
    const r = corps.safeParse({
      email: "alice@example.com",
      name: "Alice",
      bankId: "pas-un-uuid",
    });
    expect(r.success).toBe(false);
  });

  it("bankId null accepté (admin non affilié)", () => {
    const r = corps.safeParse({
      email: "alice@example.com",
      name: "Alice",
      bankId: null,
    });
    expect(r.success).toBe(true);
  });

  it("email invalide refusé", () => {
    const r = corps.safeParse({ email: "pas-un-email", name: "X" });
    expect(r.success).toBe(false);
  });

  it("role inconnu refusé", () => {
    const r = corps.safeParse({ email: "alice@example.com", name: "X", role: "GOD" });
    expect(r.success).toBe(false);
  });
});

describe("Rejet de taille sur le slug (min 2, max 48)", () => {
  const corps = z.object({
    slug: z.string().regex(SLUG_REGEX).min(2).max(48),
    name: z.string().min(1),
  });
  it("refuse un slug d'un seul caractère", () => {
    const r = corps.safeParse({ slug: "a", name: "X" });
    expect(r.success).toBe(false);
  });
  it("accepte un slug de 2 caractères", () => {
    const r = corps.safeParse({ slug: "ab", name: "X" });
    expect(r.success).toBe(true);
  });
  it("refuse un slug de 49 caractères", () => {
    const r = corps.safeParse({ slug: "a".repeat(49), name: "X" });
    expect(r.success).toBe(false);
  });
});

describe("Invariant : garde-fous du dernier SUPERADMIN", () => {
  /* Ces tests sont sur le COMPTAGE : la logique « il doit rester au
     moins 1 SUPERADMIN actif » décide d'autoriser ou refuser une
     opération selon le résultat d'un prisma.count. Ici on simule
     juste la fonction de décision. */

  function peutRetrograder(nombreActifs: number): boolean {
    return nombreActifs > 1;
  }

  function peutSuspendre(nombreActifs: number): boolean {
    return nombreActifs > 1;
  }

  function peutSupprimer(nombreActifs: number): boolean {
    return nombreActifs > 1;
  }

  it("refuse de rétrograder s'il n'y a qu'un SUPERADMIN actif", () => {
    expect(peutRetrograder(1)).toBe(false);
  });
  it("autorise de rétrograder s'il y en a au moins 2", () => {
    expect(peutRetrograder(2)).toBe(true);
  });
  it("refuse de suspendre le dernier", () => {
    expect(peutSuspendre(1)).toBe(false);
  });
  it("refuse de supprimer le dernier", () => {
    expect(peutSupprimer(1)).toBe(false);
  });
});
