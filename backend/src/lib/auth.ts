import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { FastifyReply, FastifyRequest } from "fastify";
import { env } from "./env.js";
import { prisma } from "./prisma.js";
import { refusHorsPerimetre } from "./scopeUtilisateurs.js";
import { getTokenSettings } from "./tokenSettings.js";

export type AuthRole = "CLIENT" | "ADMIN";

export interface AuthPayload {
  sub: string;
  role: AuthRole;
  adminRole?: "SUPERADMIN" | "ADMIN";
  /**
   * Génération de session vue à l'émission (User.tokenVersion). Un changement de
   * mot de passe incrémente le compteur en base : tous les jetons émis avant
   * portent alors une valeur périmée et sont refusés par requireClient.
   * Facultatif dans le type pour rester compatible avec les jetons d'avant la
   * migration — ceux-là valent 0, comme le défaut de la colonne.
   */
  tv?: number;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthPayload;
  }
}

const TOKEN_TTL = "12h";
/** Durée en secondes alignée sur TOKEN_TTL — utilisée par le cookie maxAge. */
const TOKEN_TTL_SECONDES = 12 * 60 * 60;

/* ─── Audit sécurité : JWT en cookie HttpOnly plutôt qu'en localStorage ───
   Jusqu'à cette version, le JWT était renvoyé dans le body de /login et
   stocké en localStorage côté client. Toute XSS (peu importe la page)
   lisait alors `localStorage.getItem('ek_jwt')` et exfiltrait la session
   complète. On passe à un cookie HttpOnly + Secure + SameSite=Lax qui
   n'est PAS accessible au JS. Contre le CSRF, on pose en parallèle un
   cookie non-HttpOnly `ek_csrf` que le front lit et renvoie dans un
   en-tête `X-CSRF-Token` sur toute requête mutante ; un attaquant tiers
   ne peut pas lire ce cookie depuis une autre origine, donc ne peut pas
   fabriquer le header — c'est le motif « double-submit cookie ».

   Le front n'envoie plus `Authorization: Bearer ...` ; le cookie part
   automatiquement avec chaque fetch same-origin. Les anciens clients qui
   enverraient encore Bearer continuent d'être acceptés (fallback de
   lecture), mais cette tolérance disparaîtra dans un cycle de déploiement. */
export const AUTH_COOKIE = "ek_session";
export const CSRF_COOKIE = "ek_csrf";
export const CSRF_HEADER = "x-csrf-token";

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 12);
}

export function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function signToken(payload: AuthPayload): string {
  /* Signe TOUJOURS avec le secret CURRENT. Pendant une rotation, le
     serveur accepte aussi les jetons signés avec PREVIOUS en lecture
     (voir extractPayload), mais il ne doit JAMAIS en émettre de
     nouveaux : un nouveau jeton signé avec l'ancien secret ne
     disparaîtrait pas quand on retire PREVIOUS du .env. */
  return jwt.sign(payload, env.jwtSecretCurrent, { expiresIn: TOKEN_TTL });
}

/**
 * Pose les cookies de session (HttpOnly) et CSRF (lisible par le JS).
 * Appelée par chaque route qui crée ou prolonge une session : login
 * client, login admin, bascule client final en session complète, etc.
 */
export function setAuthCookies(reply: FastifyReply, token: string): string {
  const csrfToken = randomBytes(32).toString("hex");
  const base = {
    path: "/",
    secure: env.isProduction,
    sameSite: "lax" as const,
    maxAge: TOKEN_TTL_SECONDES,
  };
  reply.setCookie(AUTH_COOKIE, token, { ...base, httpOnly: true });
  reply.setCookie(CSRF_COOKIE, csrfToken, { ...base, httpOnly: false });
  return csrfToken;
}

/**
 * Supprime les cookies de session. Appelée au logout, ou quand la session
 * détectée est périmée côté serveur (compte suspendu, tokenVersion
 * incrémentée par un reset de mot de passe), pour éviter que le
 * navigateur continue d'envoyer un cookie qui ne vaut plus rien.
 */
export function clearAuthCookies(reply: FastifyReply): void {
  const base = { path: "/", secure: env.isProduction, sameSite: "lax" as const };
  reply.clearCookie(AUTH_COOKIE, base);
  reply.clearCookie(CSRF_COOKIE, base);
}

/* Méthodes « sûres » au sens CSRF — pas de mutation. OPTIONS est un
   préflight CORS, il ne porte jamais d'action utilisateur. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Vérifie la défense CSRF double-submit SUR LES MUTATIONS QUI ARRIVENT
 * VIA COOKIE. Deux règles :
 *
 *  1. Si la requête s'authentifie par Bearer (ancien client, script
 *     externe), on ne vérifie PAS : Bearer n'est pas vulnérable au CSRF
 *     parce qu'un onglet tiers ne peut pas poser le header Authorization
 *     cross-origin sans CORS explicite.
 *  2. Si elle arrive via cookie `ek_session`, l'en-tête `X-CSRF-Token`
 *     doit être présent ET égal au cookie `ek_csrf`. Un attaquant tiers
 *     peut déclencher un POST depuis une page piégée (le navigateur
 *     enverra le cookie de session), mais ne peut PAS lire le cookie
 *     `ek_csrf` depuis son origine, donc ne peut pas fabriquer l'en-tête.
 *
 * Les GET ne sont jamais vérifiés : les mutations ne doivent pas passer
 * en GET (bonne pratique REST déjà respectée dans ce code).
 */
/* Exporté UNIQUEMENT pour les tests unitaires de la logique CSRF
   (test/unit/csrf.test.ts). La route de production n'en appelle qu'une
   seule lecture — via requireClient/requireAdmin — ne JAMAIS le réappeler
   depuis une route pour « raffermir » la défense : la simple présence
   d'un hook de route suffit, un double appel masquerait un trou. */
export function csrfOk(request: FastifyRequest): boolean {
  if (SAFE_METHODS.has(request.method)) return true;
  const sessionCookie = request.cookies?.[AUTH_COOKIE];
  if (!sessionCookie) return true; // auth par Bearer → pas de CSRF à vérifier
  const cookieVal = request.cookies?.[CSRF_COOKIE];
  const headerVal = request.headers[CSRF_HEADER];
  if (typeof cookieVal !== "string" || cookieVal.length === 0) return false;
  if (typeof headerVal !== "string" || headerVal.length === 0) return false;
  /* Comparaison à temps constant pour écarter les oracles de timing.
     Buffer.from(string).equals(Buffer.from(other)) n'est PAS constant ;
     on compare par longueur + XOR caractère par caractère. */
  if (cookieVal.length !== headerVal.length) return false;
  let diff = 0;
  for (let i = 0; i < cookieVal.length; i++) {
    diff |= cookieVal.charCodeAt(i) ^ headerVal.charCodeAt(i);
  }
  return diff === 0;
}

async function extractPayload(request: FastifyRequest): Promise<AuthPayload | null> {
  /* Priorité au cookie (nouveau mécanisme). Fallback Bearer pour :
     - les scripts/bots internes qui s'authentifient via jeton d'API,
     - les clients web pas encore rechargés après déploiement. */
  const cookieToken = request.cookies?.[AUTH_COOKIE];
  let token: string | null = null;
  if (typeof cookieToken === "string" && cookieToken.length > 0) {
    token = cookieToken;
  } else {
    const header = request.headers.authorization;
    if (header?.startsWith("Bearer ")) token = header.slice("Bearer ".length);
  }
  if (!token) return null;

  /* Essai avec CURRENT d'abord. Si la signature échoue ET qu'une
     rotation est en cours (previousSecretAcceptedUntil dans le futur),
     on essaie PREVIOUS. */
  let payload: AuthPayload | null = null;
  try {
    payload = jwt.verify(token, env.jwtSecretCurrent) as AuthPayload;
  } catch {
    if (env.jwtSecretPrevious) {
      const settings = await getTokenSettings();
      const fenetreOuverte =
        settings.previousSecretAcceptedUntil !== null &&
        settings.previousSecretAcceptedUntil.getTime() > Date.now();
      if (fenetreOuverte) {
        try {
          payload = jwt.verify(token, env.jwtSecretPrevious) as AuthPayload;
        } catch {
          /* chute vers le return null plus bas */
        }
      }
    }
  }
  return payload;
}

/**
 * Compare le `iat` du JWT au kill-switch global de son rôle. Un jeton
 * signé AVANT le kill-switch est rejeté, peu importe sa validité
 * cryptographique. Lecture via cache 30 s (voir tokenSettings.ts).
 */
async function respecteKillSwitch(payload: AuthPayload & { iat?: number }): Promise<boolean> {
  const seuil =
    payload.role === "ADMIN"
      ? (await getTokenSettings()).adminInvalidBefore
      : (await getTokenSettings()).clientInvalidBefore;
  if (!seuil) return true;
  const iatMs = (payload.iat ?? 0) * 1000;
  return iatMs >= seuil.getTime();
}

/**
 * Vérifie à CHAQUE requête que le porteur du jeton est toujours en règle.
 *
 * Un JWT est valide 12 h : sans cette relecture, suspendre un client ne l'arrêtait
 * pas — son jeton d'avant la suspension continuait de consulter les soldes, de créer
 * des virements et de révéler son numéro de carte pendant tout le reste du TTL.
 * C'est une lecture sur clé primaire, indexée : le coût est négligeable.
 */
export async function requireClient(request: FastifyRequest, reply: FastifyReply) {
  const payload = await extractPayload(request);
  if (!payload || payload.role !== "CLIENT") {
    return reply.code(401).send({ error: "Authentification client requise" });
  }
  if (!csrfOk(request)) {
    return reply.code(403).send({ error: "Jeton CSRF manquant ou invalide." });
  }
  if (!(await respecteKillSwitch(payload))) {
    /* Kill-switch global clients posé après l'émission de ce jeton →
       on refuse et on nettoie le cookie. */
    clearAuthCookies(reply);
    return reply.code(401).send({
      error: "Session invalidée par la banque. Reconnectez-vous.",
      code: "SESSION_REVOKED",
    });
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { status: true, tokenVersion: true },
  });
  if (!user || user.status !== "ACTIVE") {
    /* Session périmée ET cookie encore présent → on nettoie le cookie
       pour que le navigateur arrête de le présenter à chaque page. */
    clearAuthCookies(reply);
    return reply.code(401).send({ error: "Session expirée ou compte inactif" });
  }

  // Le mot de passe a changé depuis l'émission de ce jeton : on le refuse.
  // C'est ce qui fait qu'un client qui se croit compromis chasse réellement
  // l'intrus au lieu de lui laisser jusqu'à 12 h d'accès aux soldes, aux PDF,
  // aux virements et au numéro de carte en clair.
  if ((payload.tv ?? 0) !== user.tokenVersion) {
    clearAuthCookies(reply);
    return reply.code(401).send({ error: "Session expirée, veuillez vous reconnecter" });
  }

  request.auth = payload;
}

export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  const payload = await extractPayload(request);
  if (!payload || payload.role !== "ADMIN") {
    return reply.code(401).send({ error: "Authentification admin requise" });
  }
  if (!csrfOk(request)) {
    return reply.code(403).send({ error: "Jeton CSRF manquant ou invalide." });
  }
  if (!(await respecteKillSwitch(payload))) {
    clearAuthCookies(reply);
    return reply.code(401).send({
      error: "Session administrateur invalidée. Reconnectez-vous.",
      code: "SESSION_REVOKED",
    });
  }

  // Un administrateur supprimé ne doit pas continuer d'agir avec un jeton encore valide.
  // Même check de tokenVersion que pour les clients : un reset de mot de passe
  // admin chasse ses propres sessions (incrémente AdminUser.tokenVersion).
  const admin = await prisma.adminUser.findUnique({
    where: { id: payload.sub },
    select: { id: true, tokenVersion: true, role: true, bankId: true },
  });
  if (!admin) {
    clearAuthCookies(reply);
    return reply.code(401).send({ error: "Session expirée ou compte administrateur inconnu" });
  }
  if ((payload.tv ?? 0) !== admin.tokenVersion) {
    clearAuthCookies(reply);
    return reply.code(401).send({ error: "Session expirée, veuillez vous reconnecter" });
  }

  request.auth = payload;

  // Un administrateur rattaché à une banque ne sort pas de son périmètre.
  if (admin.role === "ADMIN" && admin.bankId) {
    const refus = await refusHorsPerimetre(request, admin.bankId);
    if (refus) return reply.code(refus.code).send({ error: refus.error });
  }
}

/* ─── MODE « SUDO » POUR LES ACTIONS SENSIBLES ADMIN ───────────────────
   Quand un admin a activé la 2FA, les actions à fort impact (crédit ou
   débit manuel d'un compte, suspension / blocage, suppression) exigent
   EN PLUS de la session un sudo-token obtenu en resaisissant un code
   TOTP frais. Durée courte (5 min), lié à l'adminId, remis en header
   `X-Admin-Sudo`. Pensée comme la commande `sudo` d'Unix : « tu as déjà
   prouvé que tu es admin au login, prouve-le encore MAINTENANT pour
   cette action-ci ».

   Pourquoi ce mécanisme et pas « toujours redemander le mot de passe » :
   le mdp admin se retape souvent (sessions longues) et a tendance à être
   plus faible en mémoire musculaire ; le TOTP est un code frais, 6
   chiffres, non rejouable au-delà de 30 s. C'est aussi la défense qui
   tient quand une XSS a volé le cookie de session : sans le téléphone
   de l'admin, l'attaquant peut lister des clients mais pas en vider un.

   Les admins SANS 2FA active ne sont pas concernés : requireAdminSudo
   laisse passer, le logging audit garde la trace. On ne force pas la
   bascule — voir schema.prisma : la 2FA admin est opt-in. */
const SUDO_TTL_SECONDES = 5 * 60;
const SUDO_HEADER = "x-admin-sudo";

interface SudoPayload {
  sub: string; // adminId
  kind: "sudo";
}

/* ─── Challenge 2FA entre /admin/login (étape 1) et /admin/login/totp (étape 2) ───
   On ne pose pas de cookie de session tant que le second facteur n'est
   pas validé — mais il faut malgré tout un identifiant d'étape pour que
   /login/totp sache à QUEL admin le code s'applique. Ce challenge est un
   JWT court (5 min) signé avec le secret serveur, kind "admin-2fa-challenge",
   lié à l'adminId. Ni cookie ni localStorage : il transite dans le body
   de la réponse de l'étape 1 et le corps de l'étape 2 (résistant à l'XSS
   de la page de login, puisque la page est réduite au minimum). */
const CHALLENGE_TTL_SECONDES = 5 * 60;

interface AdminChallengePayload {
  sub: string;
  kind: "admin-2fa-challenge";
}

export function signAdminChallenge(adminId: string): string {
  const payload: AdminChallengePayload = { sub: adminId, kind: "admin-2fa-challenge" };
  return jwt.sign(payload, env.jwtSecretCurrent, { expiresIn: CHALLENGE_TTL_SECONDES });
}

export function verifyAdminChallenge(token: string): string | null {
  /* Challenge TTL = 5 min. Même mécanique de rotation que pour les
     sessions : on essaie CURRENT puis PREVIOUS si la fenêtre est
     ouverte. Dans la pratique, un challenge émis juste avant la
     rotation reste utilisable 5 min de plus — c'est inoffensif. */
  const essais: Array<string | null> = [env.jwtSecretCurrent, env.jwtSecretPrevious];
  for (const secret of essais) {
    if (!secret) continue;
    try {
      const payload = jwt.verify(token, secret) as AdminChallengePayload;
      if (payload.kind !== "admin-2fa-challenge") return null;
      return payload.sub;
    } catch {
      /* essaie le suivant */
    }
  }
  return null;
}

export function signSudoToken(adminId: string): string {
  const payload: SudoPayload = { sub: adminId, kind: "sudo" };
  return jwt.sign(payload, env.jwtSecretCurrent, { expiresIn: SUDO_TTL_SECONDES });
}

/** Rendu à titre informatif pour l'UI (compte à rebours côté admin). */
export function sudoTokenTtlSecondes(): number {
  return SUDO_TTL_SECONDES;
}

/**
 * Vérifie le sudo-token admin EN PLUS de la session. À brancher en
 * preHandler sur chaque route qui modifie un compte client sans qu'un
 * virement en PENDING ait déjà été demandé par le client lui-même.
 *
 * Ordre : requireAdmin d'abord (vérifie session + CSRF), PUIS
 * requireAdminSudo. requireAdminSudo s'appuie sur request.auth posé par
 * requireAdmin — sans ça, retour 500 (bug de câblage).
 */
export async function requireAdminSudo(request: FastifyRequest, reply: FastifyReply) {
  const auth = request.auth;
  if (!auth || auth.role !== "ADMIN") {
    return reply.code(401).send({ error: "Authentification admin requise" });
  }

  /* Admin SANS 2FA active → sudo non exigé. On ne bloque pas les admins
     historiques qui n'ont pas encore enrôlé la 2FA ; l'exigence ne se
     déclenche que pour ceux qui l'ont activée. */
  const admin = await prisma.adminUser.findUnique({
    where: { id: auth.sub },
    select: { totpEnabledAt: true },
  });
  if (!admin) {
    return reply.code(401).send({ error: "Compte administrateur inconnu" });
  }
  if (!admin.totpEnabledAt) {
    return; // opt-in : pas de 2FA → pas de sudo
  }

  const header = request.headers[SUDO_HEADER];
  const token = typeof header === "string" ? header : null;
  if (!token) {
    return reply.code(401).send({
      error: "Cette action demande une revérification 2FA.",
      code: "SUDO_REQUIRED",
    });
  }
  /* Comme pour les sessions, essaie CURRENT puis PREVIOUS si la fenêtre
     de rotation est ouverte. Sudo TTL = 5 min donc le risque de voir un
     token sudo signé par l'ancien secret est rare, mais il existe
     (admin en train de faire une action pendant la bascule). */
  let payload: SudoPayload | null = null;
  const essais: Array<string | null> = [env.jwtSecretCurrent];
  if (env.jwtSecretPrevious) {
    const settings = await getTokenSettings();
    if (
      settings.previousSecretAcceptedUntil !== null &&
      settings.previousSecretAcceptedUntil.getTime() > Date.now()
    ) {
      essais.push(env.jwtSecretPrevious);
    }
  }
  for (const secret of essais) {
    if (!secret) continue;
    try {
      payload = jwt.verify(token, secret) as SudoPayload;
      break;
    } catch {
      /* essaie le suivant */
    }
  }
  if (!payload) {
    return reply.code(401).send({
      error: "Revérification 2FA expirée. Resaisissez votre code.",
      code: "SUDO_EXPIRED",
    });
  }
  if (payload.kind !== "sudo" || payload.sub !== auth.sub) {
    return reply.code(401).send({
      error: "Revérification 2FA invalide.",
      code: "SUDO_INVALID",
    });
  }
}
