import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { getPublicSiteConfig } from "../lib/siteConfig.js";
import { INSTANCE_ID, banqueDeLHote, banqueDuSlug, logoSvg } from "../lib/banques.js";
import { situerMedia } from "../lib/logoFichier.js";
import { dimensionsImage } from "../lib/mailer.js";
import { CODE_ROOT } from "../lib/storage.js";

/**
 * L'image peut-elle servir d'icône à l'application installée ? Les navigateurs
 * n'acceptent qu'un SVG ou une image carrée d'au moins 144 px.
 */
async function iconeInstallable(url: string | null | undefined) {
  if (!url) return null;
  if (url.endsWith(".svg")) return { src: url, sizes: "any", type: "image/svg+xml" };
  const place = situerMedia(url);
  if (!place) return null;
  const image = await fs.readFile(place.fichier).catch(() => null);
  const taille = image && dimensionsImage(image);
  if (!taille || taille.w !== taille.h || taille.w < 144) return null;
  const type = place.extension === ".png" ? "image/png" : "image/jpeg";
  return { src: url, sizes: `${taille.w}x${taille.h}`, type };
}

/** Configuration publique consommée par les 3 frontends. Aucune authentification. */
export async function siteRoutes(app: FastifyInstance) {
  app.get("/api/site-config", async (request, reply) => {
    reply.header("Cache-Control", "no-cache");
    return getPublicSiteConfig(await banqueDeLHote(request.headers.host));
  });

  /** L'application installée sur un téléphone porte le nom et l'icône de la banque. */
  app.get("/app/manifest.webmanifest", async (request, reply) => {
    const banque = await banqueDeLHote(request.headers.host);
    const { brand, locale } = await getPublicSiteConfig(banque);
    const manifeste = JSON.parse(
      await fs.readFile(path.join(CODE_ROOT, "client-app", "manifest.webmanifest"), "utf8")
    );
    const nom = brand.full.trim() || "OpenBanking";
    manifeste.name = `${nom} — Espace client`;
    manifeste.short_name = nom;
    manifeste.lang = locale.language;
    manifeste.description = `Mon espace bancaire ${nom} : comptes, virements, cartes, budget.`;
    const icone =
      (await iconeInstallable(brand.faviconUrl)) ??
      (await iconeInstallable(brand.logoUrl)) ??
      (banque ? await iconeInstallable(`/brand/${banque.slug}/logo.svg`) : null);
    if (icone) manifeste.icons = [{ ...icone, purpose: "any" }];
    reply.header("Cache-Control", "no-cache");
    return reply.type("application/manifest+json").send(JSON.stringify(manifeste));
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
