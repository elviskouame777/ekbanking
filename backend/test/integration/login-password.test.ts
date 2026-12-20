import { describe, it, expect } from "vitest";
import bcrypt from "bcryptjs";
import { prisma } from "./setup.js";

/**
 * Test d'intégration du cœur du flow de login : hash à l'inscription,
 * compare à la connexion. S'applique à l'inscription utilisateur et à
 * la connexion admin — les deux utilisent bcryptjs.compare contre
 * passwordHash.
 *
 * On NE lance PAS Fastify ici : la route POST /api/auth/login est
 * couverte par les tests fumigènes à la main, et les tests d'intégration
 * full-stack (app.inject) viendront dans une PR dédiée. Ici on vise la
 * garantie minimale que :
 *   1. bcrypt pose un hash qui matche la source
 *   2. deux hashes du MÊME mot de passe diffèrent (salt par appel)
 *   3. un hash tiré de la DB se vérifie sans retransformation
 */
describe("Flow de mot de passe — hash à l'écriture, compare à la lecture", () => {
  it("un hash fraichement généré matche son mot de passe", async () => {
    const hash = await bcrypt.hash("CorrectHorse!42", 10);
    expect(await bcrypt.compare("CorrectHorse!42", hash)).toBe(true);
    expect(await bcrypt.compare("wrong", hash)).toBe(false);
  });

  it("deux hashes du MÊME mot de passe diffèrent (salt par appel)", async () => {
    /* Protection anti-ciblage : si tous les users utilisent « 123456 »,
       leurs hashes doivent rester distincts — sinon un attaquant qui
       lit la table repère d'un coup les comptes avec un mot de passe
       trivial. */
    const h1 = await bcrypt.hash("123456", 10);
    const h2 = await bcrypt.hash("123456", 10);
    expect(h1).not.toBe(h2);
    /* Les deux doivent néanmoins se vérifier contre le même mot. */
    expect(await bcrypt.compare("123456", h1)).toBe(true);
    expect(await bcrypt.compare("123456", h2)).toBe(true);
  });

  it("un hash persisté en DB reste vérifiable après un round-trip", async () => {
    const motDePasse = "Super$ecret!99";
    const hashOriginal = await bcrypt.hash(motDePasse, 10);

    const user = await prisma.user.create({
      data: {
        email: "roundtrip@test.local",
        passwordHash: hashOriginal,
        firstName: "RT",
        lastName: "Test",
      },
    });

    const releve = await prisma.user.findUnique({ where: { id: user.id } });
    expect(releve).not.toBeNull();

    /* Postgres retourne l'octet pour octet — pas de troncation sur
       passwordHash, qui tient facilement dans un String standard
       (60 chars pour bcrypt). */
    expect(releve!.passwordHash).toBe(hashOriginal);
    expect(await bcrypt.compare(motDePasse, releve!.passwordHash)).toBe(true);
    expect(await bcrypt.compare("wrong", releve!.passwordHash)).toBe(false);
  });
});
