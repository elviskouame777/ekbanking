/**
 * Sauvegarde automatique : quand elle part, ce qu'elle purge, ce qu'elle
 * signale, et le refus d'un fichier ou d'un code qui n'est pas le bon.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/env.js", () => ({
  env: {
    publicBaseUrl: "https://banque.essai.test",
    cardEncryptionKey: "cle-essai",
    documentEncryptionKey: "cle-essai-pieces",
  },
}));

const { aPurger, alerteSauvegarde, nomDeSauvegarde, sauvegardeDue } =
  await import("../../src/lib/sauvegardeAuto.js");
const { SauvegardeError, cheminDeZone, dechiffrerSauvegarde, normaliserCode, nouveauCode } =
  await import("../../src/lib/sauvegarde.js");

const HEURE = 3_600_000;
const maintenant = Date.parse("2026-12-29T12:00:00Z");
const ilYA = (heures: number) => new Date(maintenant - heures * HEURE);

const reglages = (r: Record<string, unknown> = {}) =>
  ({
    autoEnabled: true,
    dropboxRefreshTokenEncrypted: "jeton",
    intervalHours: 24,
    lastSuccessAt: ilYA(1),
    lastAttemptAt: ilYA(1),
    lastError: null,
    ...r,
  }) as Parameters<typeof sauvegardeDue>[0];

describe("quand part la sauvegarde automatique", () => {
  it("part une fois l'intervalle écoulé, pas avant", () => {
    expect(sauvegardeDue(reglages(), maintenant)).toBe(false);
    expect(sauvegardeDue(reglages({ lastSuccessAt: ilYA(25) }), maintenant)).toBe(true);
    expect(sauvegardeDue(reglages({ lastSuccessAt: null }), maintenant)).toBe(true);
  });

  it("ne part pas en pause ni sans compte connecté", () => {
    const due = { lastSuccessAt: null };
    expect(sauvegardeDue(reglages({ ...due, autoEnabled: false }), maintenant)).toBe(false);
    expect(
      sauvegardeDue(reglages({ ...due, dropboxRefreshTokenEncrypted: null }), maintenant)
    ).toBe(false);
  });

  it("réessaie une heure après un échec", () => {
    const echec = { lastSuccessAt: ilYA(30), lastError: "Dropbox est injoignable." };
    expect(sauvegardeDue(reglages({ ...echec, lastAttemptAt: ilYA(0.5) }), maintenant)).toBe(false);
    expect(sauvegardeDue(reglages({ ...echec, lastAttemptAt: ilYA(2) }), maintenant)).toBe(true);
  });
});

describe("ce qui alerte le super administrateur", () => {
  it("nomme chaque situation anormale, et rien quand tout va bien", () => {
    expect(alerteSauvegarde(reglages(), maintenant)).toBeNull();
    expect(alerteSauvegarde(reglages({ dropboxRefreshTokenEncrypted: null }), maintenant)).toBe(
      "non-configuree"
    );
    expect(alerteSauvegarde(reglages({ autoEnabled: false }), maintenant)).toBe("en-pause");
    expect(alerteSauvegarde(reglages({ lastError: "plein" }), maintenant)).toBe("echec");
    expect(alerteSauvegarde(reglages({ lastSuccessAt: ilYA(49) }), maintenant)).toBe("en-retard");
  });
});

describe("ménage dans Dropbox", () => {
  const nom = (adresse: string, jour: number) =>
    `openbanking-${adresse}-2026-01-${String(jour).padStart(2, "0")}-120000.obk`;

  it("garde les 30 dernières de ce serveur et ne touche à rien d'autre", () => {
    const ici = Array.from({ length: 31 }, (_, i) => nom("banque.essai.test", i + 1));
    const autres = [nom("autre.test", 1), "notes.txt", "openbanking-banque.essai.test-copie.obk"];
    expect(aPurger([...autres, ...ici], "banque.essai.test")).toEqual([
      nom("banque.essai.test", 1),
    ]);
  });

  it("nomme le fichier d'après l'adresse du serveur et l'heure", () => {
    expect(nomDeSauvegarde(new Date("2026-12-29T08:05:09Z"))).toBe(
      "openbanking-banque.essai.test-2026-12-29-080509.obk"
    );
  });
});

describe("code de récupération et fichier", () => {
  it("fabrique un code de 20 signes faciles à recopier, lu sans tenir compte de la forme", () => {
    const code = nouveauCode();
    expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/);
    expect(normaliserCode(code.toLowerCase().replace(/-/g, " "))).toBe(code.replace(/-/g, ""));
  });

  it("refuse un fichier qui n'est pas une sauvegarde", async () => {
    const dossier = await fs.mkdtemp(path.join(os.tmpdir(), "essai-"));
    const source = path.join(dossier, "faux.obk");
    await fs.writeFile(source, "x".repeat(200));
    await expect(
      dechiffrerSauvegarde(source, nouveauCode(), path.join(dossier, "clair"))
    ).rejects.toThrow(SauvegardeError);
    await fs.rm(dossier, { recursive: true, force: true });
  });

  it("n'écrit jamais un fichier restauré hors de son dossier", () => {
    expect(() => cheminDeZone("uploads", "../../.env")).toThrow(SauvegardeError);
    expect(() => cheminDeZone("uploads", "/etc/passwd")).toThrow(SauvegardeError);
    expect(() => cheminDeZone("ailleurs", "a.png")).toThrow(SauvegardeError);
    expect(cheminDeZone("uploads", "logo.svg")).toMatch(/uploads[/\\]logo\.svg$/);
  });
});
