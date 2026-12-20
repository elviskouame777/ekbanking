import { describe, it, expect } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "./setup.js";

/**
 * Test d'infrastructure : la DB est jointe, Prisma écrit et lit,
 * les contraintes d'unicité tiennent.
 *
 * Ce fichier ne teste PAS de logique métier. Son seul rôle est de
 * prouver que le pipeline de CI :
 *     service postgres → migrate deploy → test:integration
 * fonctionne. S'il échoue, l'erreur montre où regarder — DSN
 * incorrect, migrations non jouées, PrismaClient pas généré, etc.
 */
describe("Prisma + Postgres — pipeline d'intégration", () => {
  it("écrit un User et le relit avec ses champs intacts", async () => {
    const motDePasseHash = await bcrypt.hash("MotDePasse1234!", 12);

    const cree = await prisma.user.create({
      data: {
        email: "alice@test.local",
        passwordHash: motDePasseHash,
        firstName: "Alice",
        lastName: "Durand",
        customerNumber: "1000000001",
      },
    });

    const relu = await prisma.user.findUnique({ where: { id: cree.id } });

    expect(relu).not.toBeNull();
    expect(relu?.email).toBe("alice@test.local");
    expect(relu?.firstName).toBe("Alice");
    expect(relu?.customerNumber).toBe("1000000001");
    /* passwordHash doit être le HASH, pas le mot de passe en clair. */
    expect(relu?.passwordHash).not.toBe("MotDePasse1234!");
    expect(relu?.passwordHash.startsWith("$2")).toBe(true);
  });

  it("refuse deux Users avec le même email", async () => {
    await prisma.user.create({
      data: {
        email: "bob@test.local",
        passwordHash: await bcrypt.hash("x", 4),
        firstName: "Bob",
        lastName: "Martin",
      },
    });

    /* La seconde insertion doit lever une erreur de contrainte unique,
       pas se taire. Si Prisma silencieusement remplaçait, la double
       inscription deviendrait un vecteur de prise de compte. */
    await expect(
      prisma.user.create({
        data: {
          email: "bob@test.local",
          passwordHash: await bcrypt.hash("y", 4),
          firstName: "Bob2",
          lastName: "Martin2",
        },
      })
    ).rejects.toThrow();
  });

  it("truncate entre tests : chaque test voit une DB vide", async () => {
    /* Grâce à beforeEach du setup, aucun User précédent ne subsiste. */
    const nb = await prisma.user.count();
    expect(nb).toBe(0);
  });
});
