import type { FastifyInstance } from "fastify";
import { getPublicSiteConfig } from "../lib/siteConfig.js";

/** Configuration publique consommée par les 3 frontends. Aucune authentification. */
export async function siteRoutes(app: FastifyInstance) {
  app.get("/api/site-config", async (_request, reply) => {
    reply.header("Cache-Control", "no-cache");
    return getPublicSiteConfig();
  });
}
