import { describe, it, expect } from "vitest";
import type { FastifyRequest } from "fastify";
import { AUTH_COOKIE, CSRF_COOKIE, CSRF_HEADER, csrfOk } from "../../src/lib/auth.js";

/**
 * Régression pour la PR #24 (JWT → cookie HttpOnly + CSRF double-submit) :
 *
 *   csrfOk doit laisser passer les GET et les mutations authentifiées
 *   par Bearer (pas vulnérables au CSRF), et refuser les mutations qui
 *   arrivent par COOKIE sans en-tête X-CSRF-Token correct.
 *
 * Ces tests stubent juste `method`, `headers` et `cookies` de
 * FastifyRequest — csrfOk ne touche rien d'autre.
 */

function fakeRequest(opts: {
  method?: string;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
}): FastifyRequest {
  return {
    method: opts.method ?? "POST",
    cookies: opts.cookies ?? {},
    headers: opts.headers ?? {},
  } as unknown as FastifyRequest;
}

describe("csrfOk", () => {
  const BON_CSRF = "a".repeat(64);

  describe("méthodes sûres", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      it(`${method} passe toujours, même sans aucun cookie ni en-tête`, () => {
        expect(csrfOk(fakeRequest({ method }))).toBe(true);
      });
    }
  });

  describe("mutations authentifiées par cookie", () => {
    it("REFUSE une mutation sans aucun en-tête CSRF", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt", [CSRF_COOKIE]: BON_CSRF },
      });
      expect(csrfOk(req)).toBe(false);
    });

    it("REFUSE une mutation avec un en-tête CSRF vide", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt", [CSRF_COOKIE]: BON_CSRF },
        headers: { [CSRF_HEADER]: "" },
      });
      expect(csrfOk(req)).toBe(false);
    });

    it("REFUSE une mutation avec un en-tête CSRF faux", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt", [CSRF_COOKIE]: BON_CSRF },
        headers: { [CSRF_HEADER]: "b".repeat(64) }, // même longueur, différent
      });
      expect(csrfOk(req)).toBe(false);
    });

    it("REFUSE une mutation si les cookies CSRF et header diffèrent en longueur", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt", [CSRF_COOKIE]: BON_CSRF },
        headers: { [CSRF_HEADER]: "aa" },
      });
      expect(csrfOk(req)).toBe(false);
    });

    it("ACCEPTE une mutation avec cookie CSRF et header IDENTIQUES", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt", [CSRF_COOKIE]: BON_CSRF },
        headers: { [CSRF_HEADER]: BON_CSRF },
      });
      expect(csrfOk(req)).toBe(true);
    });

    it("REFUSE si le cookie CSRF est manquant alors que la session l'est", () => {
      const req = fakeRequest({
        method: "POST",
        cookies: { [AUTH_COOKIE]: "jwt" }, // pas de ek_csrf
        headers: { [CSRF_HEADER]: BON_CSRF },
      });
      expect(csrfOk(req)).toBe(false);
    });
  });

  describe("mutations authentifiées par Bearer uniquement", () => {
    it("ACCEPTE une mutation sans CSRF quand il n'y a PAS de cookie de session", () => {
      /* Bearer explicite dans Authorization → pas vulnérable CSRF (une
         page tierce ne peut pas poser ce header en cross-origin sans CORS
         explicite). On exempte. */
      const req = fakeRequest({
        method: "POST",
        cookies: {}, // aucune session cookie
        headers: { authorization: "Bearer xyz" },
      });
      expect(csrfOk(req)).toBe(true);
    });

    it("ACCEPTE même sans Authorization header si aucun cookie session n'est présent", () => {
      /* Pas de session détectée du tout — requireClient refusera plus
         haut sur l'absence de JWT ; csrfOk n'a pas à inventer un rejet. */
      const req = fakeRequest({ method: "POST", cookies: {}, headers: {} });
      expect(csrfOk(req)).toBe(true);
    });
  });
});
