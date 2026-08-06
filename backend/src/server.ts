import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import { env } from "./lib/env.js";
import { authRoutes } from "./routes/auth.js";
import { clientRoutes } from "./routes/client.js";
import { adminRoutes } from "./routes/admin.js";
import { transferRoutes } from "./routes/transfers.js";
import { siteRoutes } from "./routes/site.js";
import { adminSiteRoutes } from "./routes/adminSite.js";
import { profileRoutes } from "./routes/profile.js";
import { notificationRoutes } from "./routes/notifications.js";
import { documentRoutes } from "./routes/documents.js";
import { UPLOADS_DIR, ensureUploadsDir, MAX_UPLOAD_BYTES } from "./lib/uploads.js";
import { CODE_ROOT } from "./lib/storage.js";

// Racine du dépôt, déduite de l'emplacement du code (voir lib/storage.ts).
// Identique que l'on tourne depuis src/ (tsx) ou depuis dist/ (production).
const projectRoot = CODE_ROOT;

const app = Fastify({
  // Derrière le routeur de Render, TOUTES les requêtes arrivent de l'IP interne du
  // proxy. Sans trustProxy, request.ip vaut cette IP unique : le compteur du
  // rate-limit devient alors commun à tous les visiteurs, et le premier utilisateur
  // un peu actif ferme la porte à tous les autres. Avec trustProxy, request.ip lit
  // le X-Forwarded-For posé par Render, donc l'IP réelle du visiteur.
  trustProxy: true,
  logger: env.nodeEnv === "development" ? { transport: { target: "pino-pretty" } } : true,
});

await app.register(cors, { origin: true });

/**
 * Le quota ne doit peser QUE sur l'API.
 *
 * En global, il comptait aussi les fichiers statiques : une seule ouverture du
 * tableau de bord tire ~10 requêtes (theme.css, style.css, site-config.js,
 * icons.js, app.js + appels API), soit une vingtaine de pages vues par minute
 * pour l'ENSEMBLE des visiteurs avant que tout le monde — l'admin compris — ne
 * reçoive des 429.
 *
 * Ce hook est enregistré AVANT le plugin, pour que l'onRoute du plugin lise la
 * configuration déjà posée ici (les hooks onRoute s'exécutent dans leur ordre
 * d'ajout).
 */
app.addHook("onRoute", (routeOptions) => {
  if (!routeOptions.url?.startsWith("/api/")) return;
  routeOptions.config = {
    ...routeOptions.config,
    rateLimit: routeOptions.url.startsWith("/api/auth/")
      ? // Authentification : plafond bas et distinct, c'est la porte qu'on force.
        { max: 20, timeWindow: "1 minute" }
      : // Reste de l'API : large, un espace client actif enchaîne les appels.
        { max: 300, timeWindow: "1 minute" },
  };
});

await app.register(rateLimit, { global: false });

// Beaucoup d'actions admin (approuver, suspendre, bloquer/débloquer) sont des POST sans corps.
// Par défaut Fastify renvoie 400 si le Content-Type est JSON et le corps vide : on tolère ce cas
// en le traitant comme un objet vide. La validation zod de chaque route reste seule juge du contenu requis.
app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
  const raw = typeof body === "string" ? body.trim() : "";
  if (!raw) return done(null, {});
  try {
    done(null, JSON.parse(raw));
  } catch {
    const err = new Error("Corps JSON invalide") as Error & { statusCode?: number };
    err.statusCode = 400;
    done(err, undefined);
  }
});

await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

await app.register(authRoutes);
await app.register(clientRoutes);
await app.register(adminRoutes);
// Cycle de vie du virement (client + admin) et carnet de bénéficiaires.
await app.register(transferRoutes);
await app.register(siteRoutes);
await app.register(adminSiteRoutes);
// Espace client : profil (mot de passe / email / téléphone), boîte de notifications
// et documents PDF (relevé de compte, attestation d'IBAN).
await app.register(profileRoutes);
await app.register(notificationRoutes);
await app.register(documentRoutes);

// Médias téléversés depuis l'admin. Servis sous CSP verrouillée : un SVG de logo
// s'affiche normalement via <img>, mais ne peut exécuter aucun script s'il est
// ouvert directement — c'est le vecteur XSS classique des SVG téléversés.
await ensureUploadsDir();
await app.register(fastifyStatic, {
  root: UPLOADS_DIR,
  prefix: "/uploads/",
  decorateReply: false,
  // @fastify/static appelle setHeaders(reply, path, stat) avec une FastifyReply :
  // on passe donc par reply.header(), pas par res.setHeader().
  setHeaders(reply) {
    reply.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "public, max-age=300");
  },
});

// Sert les 3 frontends statiques depuis le même serveur (pas de CORS à gérer en dev).
await app.register(fastifyStatic, {
  root: path.join(projectRoot, "public-site"),
  prefix: "/",
});
await app.register(fastifyStatic, {
  root: path.join(projectRoot, "shared"),
  prefix: "/shared/",
  decorateReply: false,
});
await app.register(fastifyStatic, {
  root: path.join(projectRoot, "client-app"),
  prefix: "/app/",
  decorateReply: false,
});
await app.register(fastifyStatic, {
  root: path.join(projectRoot, "admin-panel"),
  prefix: "/admin/",
  decorateReply: false,
});

app.get("/health", async () => ({ ok: true }));

app.listen({ port: env.port, host: "0.0.0.0" }).then(() => {
  app.log.info(`EKBANKING API sur http://localhost:${env.port}`);
});
