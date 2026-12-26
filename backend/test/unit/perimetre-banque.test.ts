/**
 * Verrou d'un administrateur rattaché à une banque : il n'atteint que les
 * objets de sa banque, et toute route non déclarée lui est fermée.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyRequest } from "fastify";

const base = vi.hoisted(() => {
  const table = () => ({ findUnique: vi.fn() });
  return {
    user: table(),
    account: table(),
    ledgerEntry: table(),
    card: table(),
    clientDocument: table(),
    message: table(),
    beneficiary: table(),
    clientAlert: table(),
    transfer: table(),
  };
});
vi.mock("../../src/lib/prisma.js", () => ({ prisma: base }));

const { refusHorsPerimetre } = await import("../../src/lib/scopeUtilisateurs.js");

const A = "banque-a";
const B = "banque-b";

function requete(method: string, url: string, params: Record<string, string> = {}) {
  return { method, params, routeOptions: { url } } as unknown as FastifyRequest;
}
const compteDe = (bankId: string | null) => ({ user: { bankId } });
const refus = async (method: string, url: string, params?: Record<string, string>) =>
  (await refusHorsPerimetre(requete(method, url, params), A))?.code ?? null;

beforeEach(() => vi.clearAllMocks());

describe("administrateur de banque", () => {
  it("garde les listes filtrées et son profil", async () => {
    expect(await refus("GET", "/api/admin/transfers")).toBeNull();
    expect(await refus("GET", "/api/admin/cards")).toBeNull();
    expect(await refus("PUT", "/api/admin/profile/password")).toBeNull();
    expect(await refus("POST", "/api/admin/me/security/sudo")).toBeNull();
  });

  it("n'atteint pas les réglages communs ni une route non déclarée", async () => {
    expect(await refus("PUT", "/api/admin/site/settings")).toBe(403);
    expect(await refus("GET", "/api/admin/config/smtp")).toBe(403);
    expect(await refus("GET", "/api/admin/system/banks")).toBe(403);
    expect(await refus("GET", "/api/admin/route-ajoutee-demain")).toBe(403);
  });

  it("agit sur la carte de son client, pas sur celle d'une autre banque", async () => {
    base.card.findUnique.mockResolvedValueOnce({ account: compteDe(A) });
    expect(await refus("GET", "/api/admin/cards/:id/reveal", { id: "c1" })).toBeNull();
    base.card.findUnique.mockResolvedValueOnce({ account: compteDe(B) });
    expect(await refus("GET", "/api/admin/cards/:id/reveal", { id: "c2" })).toBe(404);
    base.card.findUnique.mockResolvedValueOnce(null);
    expect(await refus("GET", "/api/admin/cards/:id/reveal", { id: "inconnu" })).toBe(404);
  });

  it("ne crédite pas le compte d'un client d'une autre banque ou non affilié", async () => {
    for (const autre of [B, null]) {
      base.account.findUnique.mockResolvedValueOnce(compteDe(autre));
      expect(await refus("POST", "/api/admin/accounts/:id/adjustment", { id: "a1" })).toBe(404);
    }
  });

  it("virement entre banques : l'émetteur le traite, mais ne le supprime pas", async () => {
    const virement = { fromAccount: compteDe(A), toAccount: compteDe(B) };
    base.transfer.findUnique.mockResolvedValueOnce(virement);
    expect(await refus("POST", "/api/admin/transfers/:id/advance", { id: "t" })).toBeNull();
    base.transfer.findUnique.mockResolvedValueOnce(virement);
    expect(await refus("POST", "/api/admin/transfers/:id/delete", { id: "t" })).toBe(404);
  });
});
