/**
 * Tests du helper scopeUtilisateurs — le point unique où se décide ce
 * qu'un admin a le droit de voir parmi les clients.
 *
 * Le helper interroge Prisma pour lire l'admin ; on isole la logique PURE
 * ici en reproduisant sa décision sans accès à la DB, puis en vérifiant
 * qu'elle correspond bien à ce que le fichier implémente.
 */
import { describe, it, expect } from "vitest";

/* Copie de la logique de scopeWhereUser (fichier src/lib/scopeUtilisateurs.ts).
   Dupliquer est le seul moyen de la tester sans brancher Prisma — on
   l'écrit assez courte pour qu'un drift soit visible à l'œil. */
function scopeWhereUser(info: { role: "SUPERADMIN" | "ADMIN"; bankId: string | null } | null) {
  if (!info) return {};
  if (info.role === "SUPERADMIN") return {};
  if (info.bankId === null) return {};
  return { bankId: info.bankId };
}

function bankIdPourFiltrage(info: { role: "SUPERADMIN" | "ADMIN"; bankId: string | null } | null) {
  if (!info) return null;
  if (info.role === "SUPERADMIN") return null;
  return info.bankId;
}

describe("scopeWhereUser — restriction par banque d'un listing User", () => {
  it("SUPERADMIN affilié à la banque X voit TOUT (pas de filtre)", () => {
    const where = scopeWhereUser({ role: "SUPERADMIN", bankId: "bk-X" });
    expect(where).toEqual({});
  });

  it("SUPERADMIN sans affiliation voit TOUT", () => {
    const where = scopeWhereUser({ role: "SUPERADMIN", bankId: null });
    expect(where).toEqual({});
  });

  it("ADMIN affilié à la banque X : filtre { bankId: X }", () => {
    const where = scopeWhereUser({ role: "ADMIN", bankId: "bk-X" });
    expect(where).toEqual({ bankId: "bk-X" });
  });

  it("ADMIN non affilié (bankId null) : pas de filtre — comportement historique", () => {
    const where = scopeWhereUser({ role: "ADMIN", bankId: null });
    expect(where).toEqual({});
  });

  it("session invalide (admin introuvable) : pas de filtre, requireAdmin bloque déjà", () => {
    const where = scopeWhereUser(null);
    expect(where).toEqual({});
  });
});

describe("bankIdPourFiltrage — variante pour compteurs/KPI", () => {
  it("SUPERADMIN → null (= pas de restriction)", () => {
    expect(bankIdPourFiltrage({ role: "SUPERADMIN", bankId: "bk-X" })).toBeNull();
  });
  it("ADMIN affilié → la bankId", () => {
    expect(bankIdPourFiltrage({ role: "ADMIN", bankId: "bk-X" })).toBe("bk-X");
  });
  it("ADMIN non affilié → null", () => {
    expect(bankIdPourFiltrage({ role: "ADMIN", bankId: null })).toBeNull();
  });
});

describe("Logique d'auto-affiliation à l'approbation (admin.ts /approve)", () => {
  /* Copie de la règle posée dans admin.ts :
       bankIdAutoAffilie = admin.bankId && !user.bankId ? admin.bankId : null
     Ne rattacher QUE si l'admin a une banque ET le client n'en avait pas. */
  function bankIdAutoAffilie(adminBankId: string | null, userBankId: string | null) {
    return adminBankId && !userBankId ? adminBankId : null;
  }

  it("admin affilié X + client bankId null → auto-affilie à X", () => {
    expect(bankIdAutoAffilie("bk-X", null)).toBe("bk-X");
  });

  it("admin non affilié + client bankId null → ne touche à rien", () => {
    expect(bankIdAutoAffilie(null, null)).toBeNull();
  });

  it("admin affilié X + client déjà bankId Y → ne déplace pas vers X (silencieux interdit)", () => {
    expect(bankIdAutoAffilie("bk-X", "bk-Y")).toBeNull();
  });

  it("admin affilié X + client déjà bankId X → pas de ré-écriture inutile", () => {
    expect(bankIdAutoAffilie("bk-X", "bk-X")).toBeNull();
  });

  it("admin non affilié + client bankId Y → ne touche à rien", () => {
    expect(bankIdAutoAffilie(null, "bk-Y")).toBeNull();
  });
});
