import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * Régression pour la PR « logs + alertes 5xx ».
 *
 * La valeur de brancherAlertes5xx est entièrement dans :
 *   1. Il faut UNE alerte au premier 5xx d'un motif
 *   2. Il ne doit PAS y en avoir une seconde dans la fenêtre
 *   3. Après la fenêtre expirée, il faut à nouveau une alerte
 *   4. Un 4xx ne déclenche jamais d'alerte
 *   5. Une URL avec :id (motif routeOptions.url) est agrégée — un
 *      appel à /users/42/suspend et un à /users/7/suspend partagent
 *      la même clé anti-spam (pas 1000 alertes pour une boucle qui
 *      balaye toute la table)
 *
 * On mock notifierTelegram pour compter les appels sans envoyer de
 * message réel pendant les tests.
 */

vi.mock("../../src/lib/telegram.js", () => ({
  notifierTelegram: vi.fn(),
}));

import { notifierTelegram } from "../../src/lib/telegram.js";
import { brancherAlertes5xx, _reinitAntiSpamTests } from "../../src/lib/httpErrorAlerting.js";

/** Mini-stub Fastify avec juste ce que brancherAlertes5xx utilise. */
function fakeApp() {
  const hooks: Record<string, Array<(...args: unknown[]) => Promise<void>>> = {
    onError: [],
    onResponse: [],
  };
  const app = {
    addHook(nom: string, fn: (...args: unknown[]) => Promise<void>) {
      hooks[nom]!.push(fn);
    },
  };
  return { app, hooks };
}

function fakeRequest(opts: {
  method?: string;
  url?: string;
  routeUrl?: string;
}) {
  return {
    method: opts.method ?? "POST",
    url: opts.url ?? "/api/admin/users/42/suspend",
    routeOptions: { url: opts.routeUrl ?? "/api/admin/users/:id/suspend" },
  };
}

describe("brancherAlertes5xx", () => {
  beforeEach(() => {
    _reinitAntiSpamTests();
    vi.mocked(notifierTelegram).mockClear();
  });

  it("ignore les statuts < 500 (onResponse)", async () => {
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    await hooks.onResponse![0]!(fakeRequest({}) as never, { statusCode: 404 } as never);
    await hooks.onResponse![0]!(fakeRequest({}) as never, { statusCode: 401 } as never);
    expect(notifierTelegram).not.toHaveBeenCalled();
  });

  it("envoie UNE alerte au premier 5xx (onResponse)", async () => {
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    await hooks.onResponse![0]!(fakeRequest({}) as never, { statusCode: 500 } as never);
    expect(notifierTelegram).toHaveBeenCalledTimes(1);
  });

  it("n'envoie PAS une seconde alerte pour le même motif dans la fenêtre", async () => {
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    /* Plusieurs 5xx sur /users/:id/suspend mais avec des :id différents
       → doivent être agrégés sur la clé routeOptions.url, PAS request.url. */
    await hooks.onResponse![0]!(
      fakeRequest({ url: "/api/admin/users/42/suspend" }) as never,
      { statusCode: 500 } as never
    );
    await hooks.onResponse![0]!(
      fakeRequest({ url: "/api/admin/users/99/suspend" }) as never,
      { statusCode: 500 } as never
    );
    await hooks.onResponse![0]!(
      fakeRequest({ url: "/api/admin/users/7/suspend" }) as never,
      { statusCode: 500 } as never
    );
    expect(notifierTelegram).toHaveBeenCalledTimes(1);
  });

  it("alerte à nouveau si le statut change (500 puis 503)", async () => {
    /* La clé inclut le statut — une 503 nouvelle (base DB tombée)
       après des 500 (bug applicatif) doit se signaler même dans la
       même fenêtre. */
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    await hooks.onResponse![0]!(fakeRequest({}) as never, { statusCode: 500 } as never);
    await hooks.onResponse![0]!(fakeRequest({}) as never, { statusCode: 503 } as never);
    expect(notifierTelegram).toHaveBeenCalledTimes(2);
  });

  it("onError : envoie une alerte quand un handler throw", async () => {
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    const erreur = Object.assign(new Error("boum"), { statusCode: 500 });
    await hooks.onError![0]!(fakeRequest({}) as never, {} as never, erreur as never);
    expect(notifierTelegram).toHaveBeenCalledTimes(1);
  });

  it("onError : ignore les throw avec statusCode < 500", async () => {
    /* Fastify lève avec statusCode sur les erreurs de validation (400),
       d'auth (401, 403) — ne PAS traiter comme un incident serveur. */
    const { app, hooks } = fakeApp();
    brancherAlertes5xx(app as never);
    const erreur = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    await hooks.onError![0]!(fakeRequest({}) as never, {} as never, erreur as never);
    expect(notifierTelegram).not.toHaveBeenCalled();
  });
});
