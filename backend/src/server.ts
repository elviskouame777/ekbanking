import path from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import { env } from "./lib/env.js";
import { authRateLimitPlugin } from "./lib/authRateLimit.js";
import { authRoutes } from "./routes/auth.js";
import { verifyRoutes } from "./routes/verify.js";
import { clientRoutes } from "./routes/client.js";
import { adminRoutes } from "./routes/admin.js";
import { transferRoutes } from "./routes/transfers.js";
import { demarrerSchedulerVirements } from "./lib/schedulerTransferts.js";
import { budgetRoutes } from "./routes/budget.js";
import { demarrerSchedulerInterets } from "./lib/schedulerInteret.js";
import { demarrerSchedulerParrainage } from "./lib/schedulerParrainage.js";
import { adminTransferDeletionRoutes } from "./routes/adminTransferDeletion.js";
import { siteRoutes } from "./routes/site.js";
import { adminSiteRoutes } from "./routes/adminSite.js";
import { adminConfigRoutes } from "./routes/adminConfig.js";
import { profileRoutes } from "./routes/profile.js";
import { notificationRoutes } from "./routes/notifications.js";
import { messageRoutes } from "./routes/messages.js";
import { documentRoutes, adminDocumentRoutes } from "./routes/documents.js";
import { clientExportRoutes } from "./routes/clientExport.js";
import { clientDocumentRoutesPlugin } from "./routes/clientDocuments.js";
import { securityRoutes } from "./routes/security.js";
import { adminSecurityRoutes } from "./routes/adminSecurity.js";
import { adminMeRoutes } from "./routes/adminMe.js";
import { adminSystemSecurityRoutes } from "./routes/adminSystemSecurity.js";
import { adminSystemTenantsRoutes } from "./routes/adminSystemTenants.js";
import { adminSauvegardeRoutes } from "./routes/adminSauvegarde.js";
import { demarrerSchedulerSauvegarde } from "./lib/sauvegardeAuto.js";
import { construireOptionsLogger } from "./lib/logger.js";
import { brancherAlertes5xx } from "./lib/httpErrorAlerting.js";
import { qrLoginRoutes } from "./routes/qrLogin.js";
import { closureRoutes } from "./routes/closure.js";
import { alertRoutes } from "./routes/alerts.js";
import { UPLOADS_DIR, ensureUploadsDir, MAX_UPLOAD_BYTES } from "./lib/uploads.js";
import { CODE_ROOT } from "./lib/storage.js";
import { pageDeLaBanque, servirPagesMarquees } from "./lib/pagesServies.js";

// Racine du dépôt, déduite de l'emplacement du code (voir lib/storage.ts).
// Identique que l'on tourne depuis src/ (tsx) ou depuis dist/ (production).
const projectRoot = CODE_ROOT;

const app = Fastify({
  // Derrière le routeur de Render, TOUTES les requêtes arrivent de l'IP interne du
  // proxy. Sans trustProxy, request.ip vaut cette IP unique : le compteur du
  // rate-limit devient alors commun à tous les visiteurs, et le premier utilisateur
  // un peu actif ferme la porte à tous les autres.
  //
  // ⚠️ Un NOMBRE, jamais `true`. Avec `true`, proxy-addr fait confiance à TOUTE la
  // chaîne X-Forwarded-For et retient l'entrée la plus à GAUCHE — celle que le
  // client écrit lui-même : request.ip devenait entièrement falsifiable, et TOUS
  // les compteurs qui en dérivent (seaux « ip: » et « ip+mail: » du plugin
  // authRateLimit, quota de @fastify/rate-limit) s'effondraient — il suffisait de
  // changer d'en-tête à chaque essai pour forcer un mot de passe sans plafond.
  // Avec un nombre n, proxy-addr parcourt [socket.remoteAddress, ...XFF inversé]
  // et s'arrête après n sauts.
  //
  // POURQUOI 2 ET NON 1 — mesuré en production, pas supposé (route /api/_diag/ip) :
  // Render place CLOUDFLARE devant l'application. La chaîne réellement reçue est
  //     X-Forwarded-For: <vraie IP du client>, <IP du nœud Cloudflare>
  // et le nœud Cloudflare CHANGE à chaque requête (172.70.243.71, 172.70.247.160,
  // 172.70.250.224, 172.69.156.213 sur quatre appels consécutifs).
  // Avec n = 1, request.ip valait donc ce nœud mouvant : chaque tentative tombait
  // dans un compteur neuf et la limitation ne bloquait jamais rien en production,
  // alors qu'elle fonctionnait parfaitement en local (où il n'y a aucun proxy).
  // Avec n = 2 on franchit le socket interne PUIS le nœud Cloudflare, et on
  // retient la vraie IP du client — stable, et non falsifiable : un en-tête forgé
  // par le client se retrouve poussé d'un cran vers la gauche par Cloudflare, donc
  // hors de la fenêtre de confiance.
  //
  // ⚠️ JAMAIS `true` : proxy-addr retiendrait alors l'entrée la plus à GAUCHE,
  // celle que le client écrit lui-même — request.ip redeviendrait falsifiable et
  // tous les compteurs qui en dérivent s'effondreraient.
  // Si l'hébergement change un jour de topologie, remesurer avant de retoucher.
  trustProxy: 2,
  logger: construireOptionsLogger(),
  /* Identifiant corrélé par requête, mis automatiquement dans tous les
     logs via le sérialiseur `req`. Le client reçoit aussi `x-request-id`
     en réponse (utile pour que le support puisse retrouver une ligne
     dans les logs à partir de ce qu'il a sous les yeux). */
  genReqId: () => randomUUID(),
  requestIdHeader: "x-request-id",
  requestIdLogLabel: "reqId",
});

/**
 * Pannes serveur : le visiteur reçoit une phrase, le journal garde le détail.
 * Sans ce gestionnaire, Fastify renvoyait le message brut de Prisma (adresse de
 * la base, noms des tables) jusque sur les pages de connexion.
 * Posé AVANT les routes pour qu'elles en héritent toutes.
 */
app.setErrorHandler((erreur: Error & { statusCode?: number; code?: string }, request, reply) => {
  const statut = erreur.statusCode && erreur.statusCode >= 400 ? erreur.statusCode : 500;
  // Les erreurs de la requête elle-même (400, 413, 429…) restent explicites.
  if (statut < 500) return reply.send(erreur);
  request.log.error({ err: erreur }, "erreur serveur");
  const baseInjoignable =
    erreur.name === "PrismaClientInitializationError" ||
    ["P1001", "P1002", "P1017"].includes(String(erreur.code));
  return reply.code(baseInjoignable ? 503 : statut).send({
    error: baseInjoignable
      ? "Service momentanément indisponible. Réessayez dans quelques minutes."
      : "Une erreur est survenue. Réessayez dans un instant.",
    requestId: request.id,
  });
});

/**
 * CORS — une origine NOMMÉE en production, jamais reflétée.
 *
 * `{ origin: true }` renvoie en miroir N'IMPORTE QUELLE origine appelante dans
 * `Access-Control-Allow-Origin`, et autorise l'en-tête `authorization` au
 * prévol. Rien ne fuit par là AUJOURD'HUI, et c'est mesuré, pas supposé :
 * `Access-Control-Allow-Credentials` est absent, et l'authentification est un
 * jeton porté à la main depuis localStorage — qu'un script tiers ne peut pas
 * lire. Le navigateur n'attache donc rien tout seul et une page malveillante
 * reçoit 401.
 *
 * C'est un défaut de POSTURE, et c'est précisément la porte par laquelle les
 * conversations partiraient le jour où l'authentification passerait par un
 * cookie, ou où un endpoint deviendrait lisible sans en-tête. Sur une API
 * bancaire, l'origine se nomme.
 *
 * ⚠️ La liste est construite sur `env.publicBaseUrl` — la MÊME source que
 * baseUrlPublique(), donc une variable d'environnement, JAMAIS un en-tête de
 * requête : un `Host` ou un `X-Forwarded-Host` est écrit par l'appelant, et
 * s'en servir reviendrait à laisser l'attaquant nommer l'origine de confiance.
 *
 * `credentials` reste à false : rien ici n'a besoin d'un cookie.
 *
 * Hors production, on laisse permissif — le développement local sert les trois
 * frontends depuis ce même serveur (voir fastifyStatic plus bas), et un
 * verrouillage y compliquerait sans rien protéger.
 */
const originesAutorisees = [env.publicBaseUrl].filter(
  (valeur): valeur is string => typeof valeur === "string" && valeur.length > 0
);
if (env.isProduction && originesAutorisees.length === 0) {
  app.log.warn(
    "PUBLIC_BASE_URL n'est pas défini : aucune origine n'est autorisée en CORS. " +
      "Les frontends servis par ce même serveur continuent de fonctionner (même origine, " +
      "donc pas de prévol) ; un appel depuis un autre domaine sera refusé."
  );
}
await app.register(cors, {
  origin: env.isProduction ? originesAutorisees : true,
  /* Depuis l'audit sécurité : la session passe par un cookie HttpOnly,
     non plus par Authorization: Bearer. En CORS, Access-Control-Allow-
     Credentials doit valoir true pour que le navigateur daigne joindre
     ce cookie à une requête cross-origin. Rien n'est écrit depuis une
     autre origine en prod — mais les frontends sont servis par ce même
     serveur et parlent same-origin, donc cette bascule est transparente. */
  credentials: true,
});

/* Parseur de cookies posé AVANT toutes les routes : les hooks
   requireClient/requireAdmin lisent `request.cookies.ek_session`. */
await app.register(cookie);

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

/**
 * Freinage ciblé de l'authentification (échecs de connexion, inscriptions
 * en rafale), par-dessus le quota par IP posé ci-dessus.
 *
 * L'ordre compte : APRÈS @fastify/rate-limit, dont il complète le compteur,
 * et AVANT toute route, sinon ses hooks ne s'appliqueraient qu'à celles
 * enregistrées ensuite.
 */
await app.register(authRateLimitPlugin);

/* Audit observabilité : détection des 5xx + alerte Telegram agrégée
   (5 min anti-spam par motif URL + statut). Branché AVANT les routes
   pour que son onError/onResponse voient toutes les requêtes. Voir
   lib/httpErrorAlerting.ts pour la logique anti-spam. */
brancherAlertes5xx(app);

/* Renvoie l'identifiant corrélé au client : un support qui a une
   réponse en main peut s'en servir pour retrouver la ligne dans les
   logs sans avoir à chercher par timestamp et IP. Hook onSend plutôt
   qu'onRequest : au moment d'onRequest reply.getHeader ne peut pas
   écraser un header déjà posé par le handler, onSend part juste avant
   l'envoi. */
app.addHook("onSend", async (request, reply) => {
  if (!reply.getHeader("x-request-id") && request.id) {
    reply.header("x-request-id", request.id);
  }
});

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
// Vérification de l'adresse email (lien reçu à l'inscription, renvoi, et
// récupération du lien côté administration quand le courrier n'est pas parti).
await app.register(verifyRoutes);
await app.register(clientRoutes);
await app.register(adminRoutes);
// Cycle de vie du virement (client + admin) et carnet de bénéficiaires.
await app.register(transferRoutes);
/* Pack 4 — Budget : catégories personnelles, règles d'auto-classement,
   plafonds mensuels, résumé pour graphiques, export CSV. */
await app.register(budgetRoutes);
// Suppression d'un virement DÉJÀ EXÉCUTÉ : l'impact chiffré (lecture pure) et
// l'effacement lui-même. Fichier séparé parce que c'est le seul acte du
// back-office qui DÉTRUIT des écritures comptables, et que son arbitrage
// — pourquoi la ligne Transfer part vraiment, ce que la banque y perd, et
// l'ordre non négociable des ordres SQL — tient en un encadré qu'il faut
// pouvoir relire d'un bloc. Voir l'en-tête de routes/adminTransferDeletion.ts.
await app.register(adminTransferDeletionRoutes);
await app.register(siteRoutes);
await app.register(adminSiteRoutes);
// Back-office → « Configuration » : serveur SMTP servant TOUS les envois,
// interrupteurs par type d'e-mail et modèles d'e-mails.
await app.register(adminConfigRoutes);
// Espace client : profil (mot de passe / email / téléphone), boîte de notifications
// et documents PDF (relevé de compte, attestation d'IBAN).
await app.register(profileRoutes);
await app.register(notificationRoutes);
// Messagerie sécurisée : le titulaire écrit à son conseiller, la banque répond.
// UN fil par titulaire, et AUCUNE route cliente n'accepte d'identifiant — le
// fil se déduit du porteur du jeton. Voir l'en-tête de routes/messages.ts pour
// le choix du mécanisme de temps réel (sondage adaptatif) et son coût en
// requêtes face au quota de 300/min posé plus haut.
await app.register(messageRoutes);
await app.register(documentRoutes);
// Même fichier, contexte SÉPARÉ : les deux routes par lesquelles la BANQUE édite
// le relevé et l'export d'un titulaire dont l'espace est fermé (clôture de la
// relation). Sans elles, la phrase « ils peuvent vous être délivrés sur demande »
// du refus de connexion n'avait aucun moyen d'être honorée. requireAdmin +
// logAdminAction — jamais un assouplissement de requireClient.
await app.register(adminDocumentRoutes);
// Portabilité RGPD : GET /api/client/export rend au titulaire une copie de ses
// données en JSON. Le fichier est composé en mémoire et n'atterrit JAMAIS dans
// uploads/ (servi en statique plus bas) ; le tri — secrets écartés, coordonnées
// des tiers masquées — est justifié dans lib/exportDonnees.ts.
await app.register(clientExportRoutes);
// Dossier client : pièces justificatives du titulaire (carte d'identité,
// justificatif de domicile…). Les fichiers vivent dans PRIVATE_DIR, qui n'est
// enregistré dans AUCUN fastifyStatic ci-dessous — c'est ce qui sépare une
// pièce d'identité d'une fuite. Ne jamais l'y ajouter.
await app.register(clientDocumentRoutesPlugin);
// Réglages de sécurité du titulaire : double authentification (TOTP, obligatoire)
// et code PIN de confirmation des connexions par QR code. Contient aussi
// l'ENRÔLEMENT FORCÉ — les deux seules routes qui acceptent un jeton
// d'enrôlement, c'est-à-dire le chemin d'un client qui n'a pas encore de second
// facteur et à qui la connexion n'a donc pas délivré de session.
await app.register(securityRoutes);
// Procédure de SECOURS du back-office : réarmer le second facteur d'un client qui
// a perdu son téléphone et ses codes de secours (motif écrit obligatoire).
await app.register(adminSecurityRoutes);
await app.register(adminMeRoutes);
await app.register(adminSystemSecurityRoutes);
await app.register(adminSystemTenantsRoutes);
// Super admin : sauvegarde automatique vers Dropbox et restauration sur un serveur neuf.
await app.register(adminSauvegardeRoutes);

// Connexion par QR code : l'ordinateur affiche un QR éphémère, le téléphone déjà
// connecté le scanne et confirme avec le code PIN défini ci-dessus.
await app.register(qrLoginRoutes);

// Clôture de compte : le titulaire DEMANDE, la banque DÉCIDE. Deux plugins dans
// un seul fichier (client sous requireClient, banque sous requireAdmin).
// Aucune écriture comptable, aucune suppression : une clôture est une transition
// d'état, et rien d'autre. Voir l'en-tête de routes/closure.ts.
await app.register(closureRoutes);
// Alertes affichées dans l'espace client : bannière, ou fenêtre si l'annonce
// est urgente. Aucune ne peut empêcher un titulaire d'atteindre son argent.
await app.register(alertRoutes);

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
    reply.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox"
    );
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "public, max-age=300");
  },
});

/* ── Pack 13.3 (audit) — Entêtes de sécurité GLOBAUX ─────────────────
   Jusqu'ici une CSP n'était posée que sur /uploads/. Les pages HTML
   (admin, client, vitrine) partaient sans CSP ni X-Frame-Options : une
   XSS pouvait exfiltrer vers un domaine tiers, et l'admin était iframeable
   (clickjacking « Approuver virement » superposé sur une page piégée).

   Posé en onSend pour TOUTES les réponses : les en-têtes spécifiques des
   uploads (plus restrictifs) restent prioritaires (setHeaders de
   fastifyStatic tourne avant). CSP reste tolérante — 'unsafe-inline' sur
   script et style — parce que les pages HTML du projet utilisent du style
   et du script inline ; durcir demandera une passe pour sortir ces blocs
   dans des fichiers séparés, chantier à part. Ce qu'on gagne dès
   maintenant : default-src 'self' interdit l'exfil XSS vers un tiers,
   frame-ancestors 'none' + X-Frame-Options: DENY cassent le clickjacking,
   Referrer-Policy et Permissions-Policy posent des défauts sains. */
app.addHook("onSend", async (_req, reply, payload) => {
  const ctype = String(reply.getHeader("content-type") ?? "");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Permissions-Policy", "geolocation=(), microphone=(), camera=(), payment=()");
  /* CSP seulement sur HTML : poser sur du JSON/CSS/JS/images ne sert à
     rien et complique le debug. On ne touche pas aux CSP déjà posées
     (uploads). */
  if (ctype.startsWith("text/html") && !reply.getHeader("content-security-policy")) {
    /* Google Fonts est explicitement autorisé (les pages chargent
       fonts.googleapis.com pour le CSS et fonts.gstatic.com pour les .woff).
       C'est la SEULE origine tierce du projet aujourd'hui — toute nouvelle
       intégration externe devra s'ajouter ici. */
    reply.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "img-src 'self' data: blob:",
        "font-src 'self' data: https://fonts.gstatic.com",
        "script-src 'self' 'unsafe-inline'",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
      ].join("; ")
    );
  }
  return payload;
});

// Les pages HTML partent avec la marque et le thème de la banque de l'adresse.
servirPagesMarquees(app);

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

/* Adresses courtes : /admin (super admin et admins) et /app (clients) mènent à
   leur page de connexion, au lieu d'un 404. */
for (const dossier of ["admin", "app"]) {
  for (const chemin of [`/${dossier}`, `/${dossier}/`]) {
    app.get(chemin, async (_request, reply) => reply.redirect(`/${dossier}/login.html`));
  }
}

app.get("/health", async () => ({ ok: true }));

/* Handler 404 personnalisé : sert public-site/404.html (page aux couleurs de
   la banque, avec bouton retour) pour toute requête HTML non matchée. Les
   requêtes API et les assets reçoivent un JSON compact.

   Ordre important : enregistré APRÈS les fastifyStatic sinon ces derniers
   répondraient en premier et ce handler ne serait jamais atteint pour un
   fichier manquant. Fastify délègue aux static plugins AVANT de tomber dans
   le notFound handler quand la route n'existe pas du tout — mais pour les
   chemins préfixés par un static, il faut faire dire au static de NE PAS
   répondre 404 (allowedPath). Plus simple ici : on vit avec le 404 Fastify
   pour les sous-chemins statiques (rares), et on couvre les URLs top-level
   qui comptent (lien partagé cassé, scan de bots). */
app.setNotFoundHandler(async (request, reply) => {
  const accept = String(request.headers.accept || "");
  const url = request.url;
  // Les routes API renvoient toujours du JSON cohérent, pas une page HTML.
  if (url.startsWith("/api/") || !accept.includes("text/html")) {
    reply.code(404).send({ error: "not_found", path: url });
    return reply;
  }
  try {
    const html = await pageDeLaBanque("public-site", "404.html", request.headers.host);
    reply.code(404).type("text/html").send(html);
  } catch {
    reply.code(404).type("text/html").send("<h1>404 — Page introuvable</h1>");
  }
  return reply;
});

app.listen({ port: env.port, host: "0.0.0.0" }).then(() => {
  app.log.info(`OpenBanking API sur http://localhost:${env.port}`);
  /* Pack 3 — Ticker qui promeut les virements SCHEDULED → PENDING à l'heure
     dite. Démarre APRÈS que l'API écoute pour que ses propres requêtes vers
     Prisma ne dérangent pas le warmup Fastify. Voir lib/schedulerTransferts.ts. */
  demarrerSchedulerVirements(app.log);
  /* Pack 5 — Ticker intérêts livret. */
  demarrerSchedulerInterets(app.log);
  /* Pack 12 — Ticker prime de parrainage. */
  demarrerSchedulerParrainage(app.log);
  demarrerSchedulerSauvegarde(app.log);
});
