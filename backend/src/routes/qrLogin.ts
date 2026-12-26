import { randomBytes, timingSafeEqual } from "node:crypto";
import { banqueDeLHote, urlDeBanque } from "../lib/banques.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import QRCode from "qrcode";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { requireClient, signToken, verifyPassword, setAuthCookies } from "../lib/auth.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram } from "../lib/telegram.js";

/* ═══════════════════════════════════════════════════════════════════════════════
   CONNEXION PAR QR CODE — « façon WhatsApp Web »

   L'ORDINATEUR affiche un QR éphémère ; le TÉLÉPHONE, DÉJÀ connecté à l'espace
   client, le scanne, lit le CONTEXTE de la demande, saisit son code PIN, et
   l'ordinateur se connecte tout seul.

   ─────────────────────────────────────────────────────────────────────────────
   POURQUOI LES SESSIONS VIVENT EN MÉMOIRE, ET CE QUE CELA COÛTE

   Ces sessions ne sont pas stockées en base : une Map dans ce module, purgée en
   continu. C'est un choix, pas un raccourci —
     • elles vivent DEUX MINUTES : une table Postgres pour des lignes qui meurent
       aussitôt n'apporterait qu'un vacuum permanent ;
     • le service tourne en UNE seule instance (numInstances = 1 dans render.yaml,
       imposé par le disque persistant) : aucune requête ne peut atterrir sur un
       autre processus que celui qui a créé la session ;
     • le jeton final ne transite jamais par le disque.

   LIMITE ASSUMÉE, à connaître avant de changer l'hébergement : un redémarrage ou
   un redéploiement perd les sessions en cours. Conséquence réelle : le QR affiché
   à cet instant précis ne s'anime plus, et l'écran affiche « expiré » — il suffit
   d'en régénérer un. AUCUNE session déjà ouverte n'est touchée (le jeton est un
   JWT, il ne dépend pas de cette Map). Le jour où l'on passerait à plusieurs
   instances, ce module DOIT migrer vers un stockage partagé, sinon un
   ordinateur sondera un processus qui ne connaît pas sa session : la connexion
   par QR paraîtrait « ne jamais aboutir ».

   ─────────────────────────────────────────────────────────────────────────────
   LA MENACE : L'HAMEÇONNAGE PAR QR

   Un attaquant ouvre la page de connexion sur SA machine, récupère SON QR,
   l'affiche sur un faux site (ou l'envoie par messagerie) et pousse la victime à
   le scanner puis à taper son PIN. Il obtient alors une session complète sur le
   compte de la victime. Rien, côté serveur, ne distingue ce QR d'un QR légitime :
   il n'y a donc pas de parade unique mais un empilement de gênes.

     1. LE TÉLÉPHONE VOIT CE QU'IL AUTORISE. Avant de confirmer, l'écran affiche
        l'IP approximative de l'ordinateur demandeur, son navigateur et son
        système déclarés, l'heure de la demande, et un avertissement explicite.
        C'est la seule contre-mesure qui attaque la cause : la victime a une
        chance de reconnaître que cet ordinateur n'est pas le sien.
     2. REFUSER EST AUSSI FACILE QUE CONFIRMER (les deux boutons sont de même
        poids visuel côté page).
     3. FENÊTRE DE DEUX MINUTES, usage unique : un QR capté ne se rejoue pas, et
        l'attaquant doit être présent au moment exact du scan.
     4. UN SECRET DE SONDAGE, connu du seul créateur de la session, est exigé pour
        relever l'état (voir plus bas). Le QR, lui, ne porte que l'identifiant :
        photographier l'écran d'un tiers — épaule, partage d'écran, capture — ne
        suffit donc pas à récupérer le jeton qu'il vient d'obtenir.
     5. LE PIN EST VÉRIFIÉ CÔTÉ SERVEUR, haché (bcrypt), plafonné à trois essais
        par session ET à un quota par titulaire, avec notification au client.
     6. TOUT EST JOURNALISÉ (approbation, refus, épuisement des essais) et chaque
        connexion réussie déclenche une notification SECURITY.

   ─────────────────────────────────────────────────────────────────────────────
   MENACE SECONDAIRE : LE SONDAGE

   L'ordinateur interroge l'état en boucle. Cette route doit donc être
   BON MARCHÉ (aucun accès base : tout est déjà en mémoire, jeton compris),
   FREINÉE (intervalle minimal et plafond par SESSION, appliqués ici même), et
   MUETTE tant que rien n'est approuvé : ni existence de compte, ni nom, ni
   email — un simple « en_attente ». Une session inconnue, expirée ou déjà
   consommée répond exactement la même chose : « expire ».

   ⚠️ RYTHME DU SONDAGE — MESURÉ, PAS SUPPOSÉ. server.ts plafonne tout
   /api/auth/ à 20 requêtes par minute et par IP. Un sondage à 2 s (30/min)
   épuise donc ce quota au bout d'une quarantaine de secondes, puis récolte des
   429 jusqu'à la fin de la fenêtre : l'approbation était détectée avec jusqu'à
   vingt secondes de retard. Constaté à l'essai : 26 relevés espacés d'une
   seconde → 19 réponses, 7 refus.
   Ce module ne peut pas relever le plafond pour sa seule route : @fastify/
   rate-limit lit la configuration de la route à son ENREGISTREMENT, juste après
   le crochet onRoute de server.ts et avant tout crochet qu'un module enregistré
   plus tard pourrait ajouter. La page sonde donc à 3,2 s (≈ 19/min, sous le
   plafond) et traite un 429 comme « toujours en attente », jamais comme une
   erreur. Le jour où server.ts exemptera cette route, l'intervalle pourra
   redescendre à 2 s sans rien changer ici.

   ─────────────────────────────────────────────────────────────────────────────
   OÙ EST LE PIN

   Le PIN est choisi par le client dans son espace : il appartient au module
   « sécurité » (routes/security.ts), qui le pose, le change et le protège par le
   mot de passe. Ce fichier ne fait que LIRE son empreinte (User.pinHash) pour la
   comparer ; il ne l'écrit jamais, ne la renvoie jamais, et ne connaît pas le
   code en clair au-delà de la requête qui le présente.
   ═══════════════════════════════════════════════════════════════════════════ */

// ─────────────────────────────────────────────────────────────────────────────
// Réglages
// ─────────────────────────────────────────────────────────────────────────────

/** Durée de vie d'un QR. Court volontairement : c'est la fenêtre d'attaque. */
const DUREE_SESSION_MS = 2 * 60_000;

/** Essais de PIN tolérés sur UNE session, avant invalidation + notification. */
const MAX_ESSAIS_PIN = 3;

/**
 * Quota d'essais de PIN par TITULAIRE, toutes sessions confondues.
 * Sans lui, la limite de trois essais ne coûterait rien : il suffirait de créer
 * une session neuve tous les trois essais pour forcer un PIN à six chiffres.
 */
const MAX_ESSAIS_PIN_PAR_CLIENT = 10;
const FENETRE_ESSAIS_PIN_MS = 15 * 60_000;

/** Créations de QR tolérées par IP (le QR est une image : ce n'est pas gratuit). */
const MAX_CREATIONS_PAR_IP = 20;
const FENETRE_CREATIONS_MS = 5 * 60_000;

/** Intervalle minimal entre deux sondages d'UNE session (la page sonde à 3,2 s). */
const INTERVALLE_SONDAGE_MIN_MS = 900;

/** Sondages tolérés sur la vie d'une session (2 min à 3,2 s ≈ 38). */
const MAX_SONDAGES_PAR_SESSION = 200;

/** Plafond de sécurité de la table en mémoire (fuite mémoire = déni de service). */
const MAX_SESSIONS = 5_000;

const CHEMIN_CREATION = "/api/auth/qr/session";
const CHEMIN_ETAT = "/api/auth/qr/session/:id";
const CHEMIN_CONTEXTE = "/api/auth/qr/session/:id/contexte";
const CHEMIN_APPROBATION = "/api/auth/qr/approve";
const CHEMIN_REFUS = "/api/auth/qr/refuse";

/** En-tête portant le secret de sondage. JAMAIS en paramètre d'URL (journaux). */
const ENTETE_SECRET = "x-ek-qr-secret";

// ─────────────────────────────────────────────────────────────────────────────
// État en mémoire
// ─────────────────────────────────────────────────────────────────────────────

type EtatSession = "en_attente" | "approuve" | "refuse";

interface SessionQr {
  /** 32 octets, en hexadécimal. Imprévisible : c'est ce que porte le QR. */
  id: string;
  /**
   * Secret de sondage, remis UNIQUEMENT au créateur (l'ordinateur), jamais
   * encodé dans le QR. Voir la contre-mesure n° 4 de l'en-tête.
   */
  secret: string;
  creeeLe: number;
  expireLe: number;
  etat: EtatSession;
  /** IP et en-tête User-Agent du DEMANDEUR : c'est ce que le téléphone affiche. */
  ip: string;
  userAgent: string;
  essaisPin: number;
  /**
   * Premier client authentifié à avoir tenté d'approuver. Verrouille la session
   * sur lui : un tiers qui connaîtrait l'identifiant ne peut plus s'en servir,
   * ni pour approuver, ni pour épuiser les essais de PIN de quelqu'un d'autre.
   */
  verrouilleePar?: string;
  /** Renseignés à l'approbation seulement. Remis UNE fois, puis oubliés. */
  token?: string;
  utilisateur?: { id: string; email: string; firstName: string; lastName: string };
  /** Dernier sondage et compte des sondages : freinage propre à la session. */
  dernierSondage: number;
  sondages: number;
}

const sessions = new Map<string, SessionQr>();

/** Compteurs à fenêtre glissante (créations par IP, essais de PIN par client). */
interface Seau {
  compte: number;
  debut: number;
  fenetreMs: number;
}
const seaux = new Map<string, Seau>();

function seauDepasse(cle: string, max: number, fenetreMs: number, now: number): boolean {
  const existant = seaux.get(cle);
  const seau =
    existant && now - existant.debut < existant.fenetreMs
      ? existant
      : { compte: 0, debut: now, fenetreMs };
  seaux.set(cle, seau);
  if (seau.compte >= max) return true;
  seau.compte += 1;
  return false;
}

function purger(now: number) {
  for (const [id, session] of sessions) {
    // Une session résolue reste juste le temps que l'ordinateur vienne lire le
    // verdict ; passée sa date d'expiration elle disparaît dans tous les cas.
    if (now >= session.expireLe) sessions.delete(id);
  }
  for (const [cle, seau] of seaux) {
    if (now - seau.debut >= seau.fenetreMs) seaux.delete(cle);
  }
  // Filet : plutôt tout perdre (chacun régénère son QR) que saturer le processus.
  if (sessions.size > MAX_SESSIONS) sessions.clear();
  if (seaux.size > 50_000) seaux.clear();
}

/** Session vivante et encore en attente, ou rien. */
function sessionVivante(id: string, now: number): SessionQr | null {
  const session = sessions.get(id);
  if (!session) return null;
  if (now >= session.expireLe) {
    sessions.delete(id);
    return null;
  }
  return session;
}

// ─────────────────────────────────────────────────────────────────────────────
// Comparaison à temps constant
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Le secret de sondage est comparé sans fuite de temps. Le gain est théorique
 * — la mesure est difficile à travers un réseau — mais l'écriture ne coûte rien
 * et évite d'avoir à en débattre.
 */
function memeSecret(attendu: string, recu: string): boolean {
  const a = Buffer.from(attendu, "utf8");
  const b = Buffer.from(recu, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ─────────────────────────────────────────────────────────────────────────────
// Ce que le téléphone affiche du demandeur
// ─────────────────────────────────────────────────────────────────────────────

/**
 * IP « approximative » : le dernier segment est masqué.
 *
 * Assez précis pour que le client reconnaisse (ou non) son réseau, sans écrire
 * une adresse complète sur un écran de téléphone que quelqu'un regarde peut-être
 * par-dessus l'épaule.
 */
export function ipApprochee(ip: string): string {
  if (!ip) return "inconnue";
  if (ip === "::1" || ip === "127.0.0.1" || ip.startsWith("::ffff:127.")) {
    return "cet ordinateur (réseau local)";
  }
  const nu = ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
  const morceauxV4 = nu.split(".");
  if (morceauxV4.length === 4 && morceauxV4.every((m) => /^\d{1,3}$/.test(m))) {
    return `${morceauxV4[0]}.${morceauxV4[1]}.${morceauxV4[2]}.x`;
  }
  if (nu.includes(":")) {
    const groupes = nu.split(":").filter(Boolean).slice(0, 3);
    return groupes.length ? `${groupes.join(":")}:…` : "inconnue";
  }
  return "inconnue";
}

/** Navigateur DÉCLARÉ. Un en-tête se falsifie : c'est un indice, pas une preuve. */
export function navigateurDeclare(ua: string): string {
  if (!ua) return "navigateur inconnu";
  if (/Edg\//i.test(ua)) return "Microsoft Edge";
  if (/OPR\/|Opera/i.test(ua)) return "Opera";
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  if (/Firefox\//i.test(ua)) return "Firefox";
  if (/Chrome\//i.test(ua)) return "Chrome";
  if (/Safari\//i.test(ua)) return "Safari";
  return "navigateur inconnu";
}

/** Système DÉCLARÉ. Même réserve que ci-dessus. */
export function systemeDeclare(ua: string): string {
  if (!ua) return "système inconnu";
  if (/Windows NT/i.test(ua)) return "Windows";
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macOS";
  if (/Linux/i.test(ua)) return "Linux";
  return "système inconnu";
}

// ─────────────────────────────────────────────────────────────────────────────
// Adresse absolue du lien encodé dans le QR
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Le QR doit ouvrir une adresse ABSOLUE : le téléphone qui scanne n'a aucun
 * contexte.
 *
 * ⚠️ CETTE ORIGINE NE VIENT JAMAIS D'UN EN-TÊTE DE TRANSFERT. `request.host` et
 * `request.protocol` honorent X-Forwarded-Host et X-Forwarded-Proto dès que
 * trustProxy est réglé (il l'est : server.ts) — et ces en-têtes sont ÉCRITS PAR
 * L'APPELANT. Les tamiser sur la FORME ne sert à rien : « faux-ekbanking.example.com »
 * est un nom d'hôte parfaitement valide. La banque fabriquait donc, sur simple
 * demande, un QR code envoyant le téléphone de la victime sur le domaine d'un
 * attaquant, avec un identifiant de session RÉEL en paramètre : un clone de
 * qr-approve.html y réclamait le PIN de façon parfaitement crédible.
 *
 * L'origine est donc PUBLIC_BASE_URL, une valeur d'exploitation (render.yaml),
 * hors de portée de l'appelant.
 *
 * Repli de DÉVELOPPEMENT uniquement, quand la variable n'est pas posée :
 * `request.headers.host`, l'en-tête Host RÉEL — celui sur lequel le routeur a
 * aiguillé la requête, et non la valeur reconstruite depuis les X-Forwarded-*.
 * On garde le tamis de forme sur ce repli, et le protocole reste http seulement
 * en développement : partout ailleurs c'est https, quoi qu'annonce l'appelant.
 */
function hoteDeReplic(request: FastifyRequest): string {
  const brut = String(request.headers.host ?? "");
  if (/^(\[[0-9A-Fa-f:]{2,45}\]|[A-Za-z0-9.-]{1,253})(:\d{1,5})?$/.test(brut)) return brut;
  return `localhost:${process.env.PORT ?? 4100}`;
}

function origineSur(request: FastifyRequest): string {
  if (env.publicBaseUrl) return env.publicBaseUrl;
  const protocole = env.nodeEnv === "development" ? "http" : "https";
  return `${protocole}://${hoteDeReplic(request)}`;
}

async function urlApprobation(request: FastifyRequest, sessionId: string): Promise<string> {
  /* Le téléphone doit arriver sur la même banque que l'ordinateur. */
  const banque = await banqueDeLHote(request.headers.host);
  const origine = (banque && urlDeBanque(banque)) || origineSur(request);
  return `${origine}/app/qr-approve.html?s=${sessionId}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lecture du PIN
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Empreinte bcrypt du code PIN du titulaire, ou null s'il n'en a pas défini.
 *
 * ⚠️ DÉPENDANCE ENTRE MODULES. La colonne `User.pinHash` appartient au module
 * « sécurité » (routes/security.ts), qui la pose, la met à jour et la protège
 * par le mot de passe. Ce fichier ne fait que la LIRE, et ne la renvoie jamais,
 * ni au téléphone ni à l'ordinateur. Si elle devait un jour être renommée, la
 * compilation échouerait ici : c'est voulu — mieux vaut un build rouge qu'une
 * approbation qui répondrait silencieusement « aucun code PIN défini ».
 */
async function empreintePin(userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { pinHash: true },
  });
  return user?.pinHash ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Journal
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Trace d'une action faite par le CLIENT (logAdminAction est réservé aux
 * administrateurs : son actorId pointe sur AdminUser). Ne fait jamais échouer
 * l'opération : la connexion est déjà accordée quand on écrit.
 */
async function journaliser(
  app: FastifyInstance,
  userId: string,
  action: string,
  meta: Record<string, unknown>
) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        action,
        entityType: "User",
        entityId: userId,
        meta: meta as Prisma.InputJsonValue,
      },
    });
  } catch (err) {
    app.log.error({ err, action, userId }, "Écriture du journal d'audit impossible");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Schémas
// ─────────────────────────────────────────────────────────────────────────────

/** 32 octets en hexadécimal : la forme exacte, rien d'autre n'est examiné. */
const identifiantSession = z.string().regex(/^[0-9a-f]{64}$/, "Session inconnue");

const paramsSchema = z.object({ id: identifiantSession });

/**
 * PIN : uniquement des chiffres. La longueur exacte est l'affaire du module qui
 * le définit ; on accepte ici une plage large et on laisse bcrypt trancher —
 * refuser sur la longueur renseignerait sur le PIN du titulaire.
 */
const approbationSchema = z.object({
  sessionId: identifiantSession,
  pin: z.string().regex(/^\d{4,12}$/, "Code PIN invalide"),
});

const refusSchema = z.object({ sessionId: identifiantSession });

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

export async function qrLoginRoutes(app: FastifyInstance) {
  const balayage = setInterval(() => purger(Date.now()), 30_000);
  if (typeof balayage.unref === "function") balayage.unref();
  app.addHook("onClose", async () => {
    clearInterval(balayage);
    sessions.clear();
    seaux.clear();
  });

  /** Aucune réponse de ce module ne doit être mise en cache. */
  function sansCache(reply: FastifyReply): FastifyReply {
    return reply.header("Cache-Control", "no-store");
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. L'ORDINATEUR demande un QR
  // ───────────────────────────────────────────────────────────────────────────
  app.post(CHEMIN_CREATION, async (request, reply) => {
    const now = Date.now();
    purger(now);

    if (seauDepasse(`qr-creation|${request.ip}`, MAX_CREATIONS_PAR_IP, FENETRE_CREATIONS_MS, now)) {
      return sansCache(reply)
        .code(429)
        .send({ error: "Trop de QR codes demandés. Patientez quelques minutes." });
    }

    const id = randomBytes(32).toString("hex");
    const secret = randomBytes(32).toString("hex");
    const expireLe = now + DUREE_SESSION_MS;

    let qrDataUrl: string;
    try {
      // Image produite ICI, en data:. Aucun service tiers : un générateur externe
      // verrait passer l'identifiant de session de chacun de nos clients.
      qrDataUrl = await QRCode.toDataURL(await urlApprobation(request, id), {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 288,
      });
    } catch (err) {
      request.log.error({ err }, "Connexion par QR : génération de l'image impossible");
      return sansCache(reply)
        .code(500)
        .send({ error: "Génération du QR code impossible. Réessayez." });
    }

    sessions.set(id, {
      id,
      secret,
      creeeLe: now,
      expireLe,
      etat: "en_attente",
      ip: request.ip,
      // Tronqué : un en-tête est écrit par le client, on ne lui laisse pas
      // gonfler la mémoire du serveur ni l'écran du téléphone.
      userAgent: String(request.headers["user-agent"] ?? "").slice(0, 256),
      essaisPin: 0,
      dernierSondage: 0,
      sondages: 0,
    });

    return sansCache(reply)
      .code(201)
      .send({
        sessionId: id,
        // Remis au seul créateur, à replacer dans l'en-tête de sondage.
        secret,
        qrDataUrl,
        expiresAt: new Date(expireLe).toISOString(),
        expiresInSeconds: Math.round(DUREE_SESSION_MS / 1000),
      });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. L'ORDINATEUR sonde l'état (route appelée en boucle : rien en base)
  // ───────────────────────────────────────────────────────────────────────────
  app.get(CHEMIN_ETAT, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    // Identifiant mal formé : même réponse qu'un identifiant inconnu. Cette route
    // ne distingue jamais « n'existe pas » de « expiré » ni de « déjà consommé ».
    if (!params.success) return sansCache(reply).send({ etat: "expire" });

    const secretRecu = request.headers[ENTETE_SECRET];
    if (typeof secretRecu !== "string" || !secretRecu) {
      // Absence totale de l'en-tête : c'est un appel mal formé, pas une session
      // périmée. On le dit, sans rien révéler de la session.
      return sansCache(reply).code(400).send({ error: "Requête de sondage incomplète" });
    }

    const now = Date.now();
    const session = sessionVivante(params.data.id, now);
    if (!session || !memeSecret(session.secret, secretRecu)) {
      return sansCache(reply).send({ etat: "expire" });
    }

    // Freinage propre à la session : ni un client trop bavard ni un attaquant
    // changeant d'IP ne peuvent marteler cette route.
    session.sondages += 1;
    if (session.sondages > MAX_SONDAGES_PAR_SESSION) {
      sessions.delete(session.id);
      return sansCache(reply).send({ etat: "expire" });
    }
    if (now - session.dernierSondage < INTERVALLE_SONDAGE_MIN_MS) {
      return sansCache(reply)
        .code(429)
        .header("Retry-After", "1")
        .send({ error: "Sondage trop fréquent", retryAfter: 1 });
    }
    session.dernierSondage = now;

    if (session.etat === "en_attente") {
      // Rien d'autre. Ni compte, ni nom, ni email : à ce stade le serveur
      // lui-même ne sait pas de qui il s'agira.
      return sansCache(reply).send({
        etat: "en_attente",
        expiresAt: new Date(session.expireLe).toISOString(),
      });
    }

    // USAGE UNIQUE : le verdict est lu une fois, la session disparaît aussitôt.
    sessions.delete(session.id);

    if (session.etat === "refuse") return sansCache(reply).send({ etat: "refuse" });

    // En-tête secret exigé plus haut : ce GET ne peut pas venir d'un simple lien.
    if (session.token) setAuthCookies(reply, session.token);

    return sansCache(reply).send({
      etat: "approuve",
      token: session.token,
      user: session.utilisateur,
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. LE TÉLÉPHONE lit le contexte de la demande avant de trancher
  // ───────────────────────────────────────────────────────────────────────────
  app.get(CHEMIN_CONTEXTE, { preHandler: requireClient }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const now = Date.now();
    const session = params.success ? sessionVivante(params.data.id, now) : null;

    if (!session || session.etat !== "en_attente") {
      return sansCache(reply)
        .code(404)
        .send({
          error:
            "Cette demande de connexion n'existe plus : elle a expiré ou a déjà été traitée. " +
            "Rafraîchissez le QR code sur l'ordinateur, puis scannez-le à nouveau.",
        });
    }

    // Session déjà engagée par un AUTRE titulaire : indiscernable d'une session
    // inconnue, pour ne pas confirmer qu'un identifiant existe.
    if (session.verrouilleePar && session.verrouilleePar !== request.auth?.sub) {
      return sansCache(reply)
        .code(404)
        .send({
          error:
            "Cette demande de connexion n'existe plus : elle a expiré ou a déjà été traitée. " +
            "Rafraîchissez le QR code sur l'ordinateur, puis scannez-le à nouveau.",
        });
    }

    return sansCache(reply).send({
      ip: ipApprochee(session.ip),
      navigateur: navigateurDeclare(session.userAgent),
      systeme: systemeDeclare(session.userAgent),
      // Repris tel quel, tronqué : le téléphone l'affiche en texte brut, jamais
      // en HTML (voir client-app/qr-approve.html, tout passe par textContent).
      userAgent: session.userAgent,
      demandeeLe: new Date(session.creeeLe).toISOString(),
      expireLe: new Date(session.expireLe).toISOString(),
      secondesRestantes: Math.max(0, Math.round((session.expireLe - now) / 1000)),
      essaisRestants: Math.max(0, MAX_ESSAIS_PIN - session.essaisPin),
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. LE TÉLÉPHONE confirme, code PIN à l'appui
  // ───────────────────────────────────────────────────────────────────────────
  app.post(CHEMIN_APPROBATION, { preHandler: requireClient }, async (request, reply) => {
    const parsed = approbationSchema.safeParse(request.body);
    if (!parsed.success) {
      return sansCache(reply).code(400).send({ error: "Code PIN invalide" });
    }
    const userId = request.auth?.sub;
    if (!userId) return sansCache(reply).code(401).send({ error: "Authentification requise" });

    const now = Date.now();
    const session = sessionVivante(parsed.data.sessionId, now);
    const introuvable = {
      error:
        "Cette demande de connexion n'existe plus : elle a expiré ou a déjà été traitée. " +
        "Rafraîchissez le QR code sur l'ordinateur, puis scannez-le à nouveau.",
    };
    if (!session || session.etat !== "en_attente") {
      return sansCache(reply).code(404).send(introuvable);
    }
    // Un client n'approuve QUE pour lui-même : la session se verrouille sur le
    // premier titulaire qui la présente, et n'accepte plus personne d'autre.
    if (session.verrouilleePar && session.verrouilleePar !== userId) {
      return sansCache(reply).code(404).send(introuvable);
    }
    session.verrouilleePar = userId;

    // Quota par titulaire : la limite de trois essais par session ne vaudrait
    // rien si l'on pouvait enchaîner les sessions neuves.
    if (seauDepasse(`qr-pin|${userId}`, MAX_ESSAIS_PIN_PAR_CLIENT, FENETRE_ESSAIS_PIN_MS, now)) {
      return sansCache(reply)
        .code(429)
        .header("Retry-After", "900")
        .send({
          error:
            "Trop d'essais de code PIN. Par sécurité, la confirmation par QR code est " +
            "suspendue pendant quinze minutes.",
          retryAfter: 900,
        });
    }

    const empreinte = await empreintePin(userId);
    if (!empreinte) {
      // Ni 400 ni 401 : ce n'est pas un mauvais secret, c'est une étape manquante.
      return sansCache(reply)
        .code(409)
        .send({
          error:
            "Aucun code PIN n'est défini sur votre compte. Rendez-vous dans votre espace, " +
            "rubrique Sécurité, pour en choisir un — il sert à confirmer les connexions par QR code.",
        });
    }

    if (!(await verifyPassword(parsed.data.pin, empreinte))) {
      session.essaisPin += 1;
      const restants = MAX_ESSAIS_PIN - session.essaisPin;

      if (restants <= 0) {
        sessions.delete(session.id);
        await notify(
          userId,
          "SECURITY",
          "Confirmation par QR code refusée",
          "Trois codes PIN erronés ont été saisis pour autoriser une connexion par QR code. " +
            "La demande a été annulée. Si ce n'était pas vous, changez votre mot de passe et " +
            "votre code PIN sans attendre.",
          "/app/notifications.html"
        );
        await journaliser(app, userId, "QR_LOGIN_PIN_EPUISE", {
          sessionId: session.id,
          ip: session.ip,
        });
        return sansCache(reply)
          .code(401)
          .send({
            error:
              "Code PIN incorrect. La demande de connexion a été annulée après trois essais. " +
              "Rafraîchissez le QR code sur l'ordinateur pour recommencer.",
            essaisRestants: 0,
            sessionAnnulee: true,
          });
      }

      return sansCache(reply)
        .code(401)
        .send({
          error: `Code PIN incorrect. Il vous reste ${restants} essai${restants > 1 ? "s" : ""}.`,
          essaisRestants: restants,
        });
    }

    // ── PIN correct : on émet le jeton ────────────────────────────────────────
    // Relecture du titulaire pour prendre le tokenVersion COURANT : le jeton
    // ouvert par QR doit mourir avec les autres au prochain changement de mot de
    // passe, exactement comme celui d'une connexion classique.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        status: true,
        tokenVersion: true,
      },
    });
    if (!user || user.status !== "ACTIVE") {
      sessions.delete(session.id);
      return sansCache(reply).code(401).send({ error: "Session expirée ou compte inactif" });
    }

    session.etat = "approuve";
    session.token = signToken({ sub: user.id, role: "CLIENT", tv: user.tokenVersion });
    session.utilisateur = {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
    };

    // La voie QR délivre une session client COMPLÈTE : elle doit alerter
    // l'exploitant comme les deux autres chemins de connexion (auth.ts), sans
    // quoi « Connexion d'un client » laisserait invisible précisément la voie
    // qu'emprunte qui a mis la main sur le téléphone du client.
    // Jamais attendue : le téléphone reçoit sa réponse immédiatement.
    notifierTelegram("connexion_client", "Connexion d'un client (par QR code)", [
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Adresse IP de l'ordinateur", valeur: session.ip },
      { label: "Navigateur", valeur: navigateurDeclare(session.userAgent) },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      { label: "Second facteur", valeur: "approbation par QR code + code PIN" },
    ]);

    await notify(
      user.id,
      "SECURITY",
      "Nouvelle connexion depuis un autre appareil",
      `Vous venez d'autoriser une connexion par QR code depuis ${navigateurDeclare(
        session.userAgent
      )} sur ${systemeDeclare(session.userAgent)} (adresse ${ipApprochee(session.ip)}). ` +
        "Si ce n'était pas vous, changez votre mot de passe immédiatement.",
      "/app/notifications.html"
    );
    await journaliser(app, user.id, "QR_LOGIN_APPROUVE", {
      sessionId: session.id,
      ip: session.ip,
      navigateur: navigateurDeclare(session.userAgent),
      systeme: systemeDeclare(session.userAgent),
    });

    // Le téléphone n'apprend RIEN du jeton : il n'a pas à le connaître, et le
    // renvoyer ici lui donnerait une valeur à recopier ailleurs.
    return sansCache(reply).send({
      message: "Connexion autorisée. L'ordinateur va s'ouvrir dans quelques secondes.",
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. LE TÉLÉPHONE refuse
  // ───────────────────────────────────────────────────────────────────────────
  app.post(CHEMIN_REFUS, { preHandler: requireClient }, async (request, reply) => {
    const parsed = refusSchema.safeParse(request.body);
    if (!parsed.success) return sansCache(reply).code(400).send({ error: "Demande inconnue" });
    const userId = request.auth?.sub;
    if (!userId) return sansCache(reply).code(401).send({ error: "Authentification requise" });

    const now = Date.now();
    const session = sessionVivante(parsed.data.sessionId, now);
    if (!session || session.etat !== "en_attente") {
      return sansCache(reply).code(404).send({
        error: "Cette demande de connexion n'existe plus : elle a expiré ou a déjà été traitée.",
      });
    }
    if (session.verrouilleePar && session.verrouilleePar !== userId) {
      return sansCache(reply).code(404).send({
        error: "Cette demande de connexion n'existe plus : elle a expiré ou a déjà été traitée.",
      });
    }

    // Refus : l'état est conservé le temps que l'ordinateur vienne le lire une
    // fois (il affiche alors « demande refusée »), puis la session disparaît.
    session.verrouilleePar = userId;
    session.etat = "refuse";
    session.token = undefined;
    session.utilisateur = undefined;

    await journaliser(app, userId, "QR_LOGIN_REFUSE", { sessionId: session.id, ip: session.ip });

    return sansCache(reply).send({
      message: "Demande refusée. Aucune connexion n'a été ouverte sur cet ordinateur.",
    });
  });
}
