import type { FastifyInstance } from "fastify";
import { getPublicSiteConfig } from "../lib/siteConfig.js";
import { INSTANCE_ID, banqueDeLHote, banqueDuSlug, logoSvg } from "../lib/banques.js";

/** Configuration publique consommée par les 3 frontends. Aucune authentification. */
export async function siteRoutes(app: FastifyInstance) {
  app.get("/api/site-config", async (request, reply) => {
    reply.header("Cache-Control", "no-cache");
    return getPublicSiteConfig(await banqueDeLHote(request.headers.host));
  });

  /** Sert au super admin à vérifier qu'une adresse arrive bien sur cette installation. */
  app.get("/api/instance", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const banque = await banqueDeLHote(request.headers.host);
    return { instance: INSTANCE_ID, banque: banque?.slug ?? null };
  });

  for (const [fichier, variante] of [
    ["logo.svg", "tuile"],
    ["carte.svg", "carte"],
  ] as const) {
    app.get<{ Params: { slug: string } }>(`/brand/:slug/${fichier}`, async (request, reply) => {
      const banque = await banqueDuSlug(request.params.slug);
      if (!banque) return reply.code(404).send({ error: "Banque introuvable." });
      reply.header("Cache-Control", "no-cache");
      return reply.type("image/svg+xml").send(logoSvg(banque, variante));
    });
  }
}
