/**
 * Envoie les pages HTML déjà à la marque de la banque (voir lib/pageMarquee.ts).
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { banqueDeLHote } from "./banques.js";
import { getPublicSiteConfig } from "./siteConfig.js";
import { marquerPage, pageDemandee } from "./pageMarquee.js";
import { CODE_ROOT } from "./storage.js";

/** La page lue sur le disque, avec la banque de l'adresse demandée. */
export async function pageDeLaBanque(
  dossier: string,
  fichier: string,
  hote: string | undefined
): Promise<string> {
  const html = await fs.readFile(path.join(CODE_ROOT, dossier, fichier), "utf8");
  try {
    return marquerPage(html, await getPublicSiteConfig(await banqueDeLHote(hote)));
  } catch {
    // Base indisponible : la page part telle quelle et interrogera l'API.
    return html;
  }
}

async function servir(request: FastifyRequest, reply: FastifyReply) {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const demande = pageDemandee(request.url.split("?")[0]!);
  if (!demande) return;
  let corps: string;
  try {
    corps = await pageDeLaBanque(demande.dossier, demande.fichier, request.headers.host);
  } catch {
    return; // fichier absent : le service des fichiers statiques répond
  }
  /* L'empreinte porte sur la page complète : un changement de thème ou de nom la
     change aussitôt, et les dates du fichier ne comptent plus. */
  const etag = `"${createHash("sha1").update(corps).digest("base64url")}"`;
  reply.header("Cache-Control", "no-cache").header("ETag", etag);
  if (request.headers["if-none-match"] === etag) return reply.code(304).send();
  return reply.type("text/html; charset=utf-8").send(corps);
}

/** À brancher avant les fichiers statiques. */
export function servirPagesMarquees(app: FastifyInstance): void {
  app.addHook("onRequest", servir);
}
