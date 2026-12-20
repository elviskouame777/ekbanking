import { describe, it, expect } from "vitest";
import jwt from "jsonwebtoken";
import { signSudoToken, sudoTokenTtlSecondes } from "../../src/lib/auth.js";
import { env } from "../../src/lib/env.js";

/**
 * Régression pour la PR « 2FA admin durcissement » :
 *
 * Le sudo-token émis par /api/admin/me/security/sudo doit :
 *  1. Être signé avec le secret serveur (donc rejeté par un verify avec
 *     un autre secret).
 *  2. Porter kind="sudo" et sub=adminId exactement, pour que
 *     requireAdminSudo refuse un jeton d'une autre nature.
 *  3. Avoir un TTL court — 5 minutes ici — pour que le vol d'un
 *     sudo-token ne donne pas les clés indéfiniment.
 */

describe("signSudoToken", () => {
  it("signe un JWT décodable avec le secret serveur", () => {
    const token = signSudoToken("admin-123");
    const decoded = jwt.verify(token, env.jwtSecret) as Record<string, unknown>;
    expect(decoded.sub).toBe("admin-123");
    expect(decoded.kind).toBe("sudo");
  });

  it("refuse la vérification avec un mauvais secret", () => {
    const token = signSudoToken("admin-123");
    expect(() => jwt.verify(token, "autre-secret")).toThrow();
  });

  it("porte un TTL aligné sur sudoTokenTtlSecondes()", () => {
    const ttl = sudoTokenTtlSecondes();
    const token = signSudoToken("admin-123");
    const decoded = jwt.decode(token) as { iat: number; exp: number };
    expect(decoded.exp - decoded.iat).toBe(ttl);
  });

  it("TTL ≤ 15 minutes — garde-fou contre un élargissement accidentel", () => {
    /* Un sudo-token sert à autoriser UNE action sensible, pas à ouvrir une
       longue session parallèle. Si quelqu'un le passe à 1 h « par confort »,
       ce test se casse — c'est voulu. */
    expect(sudoTokenTtlSecondes()).toBeLessThanOrEqual(15 * 60);
  });
});
