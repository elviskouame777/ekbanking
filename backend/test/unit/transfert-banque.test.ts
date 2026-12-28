/**
 * Export et import des clients d'une banque : le fichier ne s'ouvre qu'avec son
 * mot de passe, et il ne peut rien rattacher à ce qui existe déjà ici.
 */
import { describe, expect, it, vi } from "vitest";

const base = vi.hoisted(() => ({
  user: { findMany: vi.fn() },
  account: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: base }));
vi.mock("../../src/lib/crypto.js", () => ({ encryptSecret: vi.fn(), decryptSecret: vi.fn() }));
vi.mock("../../src/lib/privateFiles.js", () => ({
  readPrivateDocument: vi.fn(),
  restorePrivateDocument: vi.fn(),
  deletePrivateDocument: vi.fn(),
}));

const { scellerArchive, ouvrirArchive, importerArchive, ArchiveError } =
  await import("../../src/lib/transfertBanque.js");

type Archive = ReturnType<typeof ouvrirArchive>;

function archive(contenu: Partial<Archive> = {}): Archive {
  return {
    format: "openbanking-banque",
    version: 1,
    exporteLe: "2026-12-27T00:00:00.000Z",
    origine: "Banque d'essai",
    fichiers: {},
    users: [{ id: "client-1", email: "client@essai.test" }],
    accounts: [],
    memberships: [],
    categories: [],
    categoryRules: [],
    monthlyBudgets: [],
    beneficiaries: [],
    transfers: [],
    ledgerEntries: [],
    cards: [],
    documents: [],
    conversations: [],
    messages: [],
    notifications: [],
    alerts: [],
    alertDismissals: [],
    ...contenu,
  };
}

describe("fichier exporté", () => {
  const fichier = scellerArchive(archive(), "mot-de-passe-long");

  it("se rouvre avec son mot de passe", () => {
    expect(ouvrirArchive(fichier, "mot-de-passe-long")).toEqual(archive());
  });

  it("reste fermé avec un autre mot de passe", () => {
    expect(() => ouvrirArchive(fichier, "un-autre-mot-de-passe")).toThrow(ArchiveError);
  });

  it("refuse un fichier qui n'est pas un export", () => {
    expect(() => ouvrirArchive(Buffer.from("x".repeat(80)), "peu-importe")).toThrow(ArchiveError);
  });
});

describe("import", () => {
  it.each([
    ["une écriture", { ledgerEntries: [{ id: "e", accountId: "compte-deja-la" }] }],
    ["une carte", { cards: [{ id: "c", accountId: "compte-deja-la" }] }],
    ["un compte", { accounts: [{ id: "a", userId: "client-deja-la" }] }],
    ["un message", { messages: [{ id: "m", conversationId: "conversation-deja-la" }] }],
  ])("refuse %s rattachée hors du fichier, sans toucher à la base", async (_nom, contenu) => {
    await expect(importerArchive(null, archive(contenu))).rejects.toThrow("ne contient pas");
    expect(base.user.findMany).not.toHaveBeenCalled();
    expect(base.$transaction).not.toHaveBeenCalled();
  });
});
