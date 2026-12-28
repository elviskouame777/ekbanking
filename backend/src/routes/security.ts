import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import {
  requireClient,
  hashPassword,
  signToken,
  verifyPassword,
  setAuthCookies,
} from "../lib/auth.js";
import { env } from "../lib/env.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram } from "../lib/telegram.js";
import { alerterSecuriteParEmail } from "../lib/mailer.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { banqueDuClient, nomDeMarque } from "../lib/banques.js";
import { pinTropDevinable } from "../lib/codeSecret.js";
import {
  NOMBRE_CODES_SECOURS,
  compterCodesSecoursRestants,
  consommerCodeSecours,
  construireUriOtpauth,
  genererCodesSecours,
  genererSecretTotp,
  qrCodeDataUrl,
  serialiserCodesSecours,
  verifierCodeTotp,
} from "../lib/totp.js";

/**
 * RÉGLAGES DE SÉCURITÉ DU CLIENT : double authentification et code PIN.
 *
 * Règle cardinale, la même que routes/profile.ts : le titulaire est TOUJOURS
 * request.auth.sub. Aucune de ces routes n'accepte d'identifiant d'utilisateur,
 * ni dans l'URL ni dans le corps — sinon un client réglerait le second facteur
 * d'un autre.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI SORT D'ICI, ET CE QUI N'EN SORT JAMAIS
 *
 *  • Le secret TOTP n'est renvoyé qu'UNE FOIS, par /totp/setup, tant qu'il est
 *    PROVISOIRE (pas encore confirmé). Un secret déjà enrôlé ne ressort plus
 *    jamais : le relire permettrait à un jeton volé de fabriquer les codes du
 *    second facteur, qui ne protégerait alors plus rien.
 *  • Les codes de secours ne sont montrés qu'à l'activation. Ensuite, seul leur
 *    NOMBRE restant est consultable.
 *  • Le PIN n'est jamais renvoyé, sous aucune forme, ni en clair ni haché.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * DEUX ÉTATS BIEN DISTINCTS
 *
 *  totpSecretEncrypted rempli + totpEnabledAt null → secret PROVISOIRE. Il ne
 *  protège rien, la connexion ne le regarde même pas. Tant que le client n'a pas
 *  prouvé qu'il lit bien les codes (/totp/enable), un enrôlement raté ne peut
 *  donc PAS l'enfermer dehors — c'est tout l'intérêt de ne pas activer d'emblée.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LA DOUBLE AUTHENTIFICATION EST DÉSORMAIS OBLIGATOIRE
 *
 * Elle n'est plus une option que le titulaire pose et retire : la banque l'exige
 * de tous. Trois conséquences, toutes visibles dans ce fichier :
 *
 *  • /totp/disable ne désactive plus rien (409 et une explication). La route est
 *    conservée plutôt que supprimée : une page laissée ouverte dans un onglet
 *    doit recevoir une phrase compréhensible, pas un 404 muet.
 *  • Un client qui n'a pas encore de second facteur ne reçoit PAS de session à la
 *    connexion : il reçoit un JETON D'ENRÔLEMENT (ci-dessous), et c'est
 *    /enroll/confirm — et lui seul — qui délivre la session, une fois le second
 *    facteur réellement posé.
 *  • Perdre son téléphone ne doit pas enfermer dehors : le titulaire peut
 *    RECONFIGURER son application (/totp/reconfigure/*) et RÉGÉNÉRER ses codes de
 *    secours (/totp/backup-codes) ; et l'administration dispose d'une procédure
 *    de secours (routes/adminSecurity.ts) pour celui qui a tout perdu.
 */

// ─────────────────────────────────────────────────────────────────────────────
// JETON D'ENRÔLEMENT — la porte étroite des clients sans second facteur
// ─────────────────────────────────────────────────────────────────────────────

/**
 * CE JETON N'EST PAS UNE SESSION, et c'est tout l'enjeu.
 *
 * Rendre la double authentification obligatoire enferme dehors, du jour au
 * lendemain, TOUS les clients existants — aucun d'eux n'en a. Il leur faut donc
 * un chemin pour l'activer, et ce chemin part d'un mot de passe correct… c'est-
 * à-dire du seul facteur qu'on vient de déclarer insuffisant. Le jeton émis à ce
 * moment doit donc ouvrir la configuration du second facteur, et RIEN d'autre.
 *
 * Quatre propriétés l'y contraignent, exactement comme le « défi » de
 * routes/auth.ts (dont il est le jumeau) :
 *
 *  • Aucun rôle. requireClient exige role === "CLIENT", requireAdmin
 *    role === "ADMIN" : présenté à n'importe quelle route des comptes, des
 *    virements ou du profil, ce jeton est refusé avec un 401. C'est ce qui fait
 *    qu'un mot de passe volé ne donne toujours accès à aucun solde.
 *  • Un marqueur de nature explicite (typ: "enroll") : un jeton de session
 *    présenté ici ne passe pas pour un jeton d'enrôlement, et réciproquement.
 *  • 15 minutes. Le temps d'installer une application d'authentification et de
 *    scanner un QR code, pas celui de faire tourner des codes à six chiffres.
 *  • Le tokenVersion vu à l'émission : un changement de mot de passe entre la
 *    connexion et la confirmation le fait tomber, comme il fait tomber les
 *    sessions ouvertes.
 *
 * ⚠️ CONTRAT AVEC routes/auth.ts : c'est POST /api/auth/client/login qui émet ce
 * jeton, en appelant signerJetonEnrolement(user.id, user.tokenVersion) et en
 * répondant { enrollmentRequired: true, enrollToken } — sans jeton de session.
 * La fonction est exportée pour ça ; elle est LA seule fabrique de ces jetons.
 */

const DUREE_JETON_ENROLEMENT = "15m";

interface ChargeEnrolement {
  sub: string;
  /** Marqueur de nature. Sciemment différent de « role » : ce jeton n'en a pas. */
  typ: "enroll";
  /** tokenVersion vu à l'émission. */
  tv: number;
  jti: string;
}

/** Fabrique du jeton d'enrôlement. Appelée par routes/auth.ts à la connexion. */
export function signerJetonEnrolement(userId: string, tokenVersion: number): string {
  const charge: ChargeEnrolement = {
    sub: userId,
    typ: "enroll",
    tv: tokenVersion,
    jti: crypto.randomBytes(16).toString("hex"),
  };
  return jwt.sign(charge, env.jwtSecret, { expiresIn: DUREE_JETON_ENROLEMENT });
}

/** Relit un jeton d'enrôlement, ou null s'il est expiré, forgé ou d'une autre nature. */
function lireJetonEnrolement(jeton: string): ChargeEnrolement | null {
  try {
    const charge = jwt.verify(jeton, env.jwtSecret);
    if (typeof charge === "string" || !charge) return null;
    const c = charge as Partial<ChargeEnrolement>;
    if (c.typ !== "enroll") return null;
    if (typeof c.sub !== "string" || typeof c.jti !== "string") return null;
    return { sub: c.sub, typ: "enroll", tv: typeof c.tv === "number" ? c.tv : 0, jti: c.jti };
  } catch {
    return null;
  }
}

/**
 * BILLET DE RECONFIGURATION — changer de téléphone sans perdre l'accès.
 *
 * Le nouveau secret ne peut pas être écrit dans totpSecretEncrypted tant qu'il
 * n'est pas confirmé : cette colonne porte le secret ACTIF, celui qu'interroge la
 * connexion. L'écraser d'emblée enfermerait dehors un client qui abandonne
 * l'opération à mi-chemin — précisément l'accident qu'on veut éviter.
 *
 * Le schéma Prisma appartient à un autre chantier : pas de colonne « secret en
 * attente » à ajouter. Le secret provisoire voyage donc CHIFFRÉ (encryptSecret,
 * la même valeur que celle qui sera stockée) dans un billet signé, remis au
 * client et rendu à la confirmation. Rien n'y fuit : le client vient de voir ce
 * secret en clair dans son QR code, c'est le sien. Et la signature interdit d'en
 * substituer un autre — un billet retouché ne se vérifie plus.
 */

const DUREE_BILLET_RECONFIGURATION = "15m";

interface ChargeReconfiguration {
  sub: string;
  typ: "reconf";
  tv: number;
  /** Nouveau secret, DÉJÀ chiffré (lib/crypto.ts) : jamais en clair dans le billet. */
  sec: string;
}

function signerBilletReconfiguration(charge: Omit<ChargeReconfiguration, "typ">): string {
  const complet: ChargeReconfiguration = { ...charge, typ: "reconf" };
  return jwt.sign(complet, env.jwtSecret, { expiresIn: DUREE_BILLET_RECONFIGURATION });
}

function lireBilletReconfiguration(billet: string): ChargeReconfiguration | null {
  try {
    const charge = jwt.verify(billet, env.jwtSecret);
    if (typeof charge === "string" || !charge) return null;
    const c = charge as Partial<ChargeReconfiguration>;
    if (c.typ !== "reconf") return null;
    if (typeof c.sub !== "string" || typeof c.sec !== "string") return null;
    return { sub: c.sub, typ: "reconf", tv: typeof c.tv === "number" ? c.tv : 0, sec: c.sec };
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Freinage des tentatives, au nom de l'utilisateur
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ces routes éprouvent des secrets (code TOTP à 6 chiffres, mot de passe) avec
 * un jeton déjà en main. Le quota général de server.ts autorise 300 requêtes par
 * minute sur /api/ : de quoi essayer les 10^6 codes possibles en quelques jours,
 * et surtout de quoi tenir la fenêtre de tolérance à portée. On pose donc un
 * compteur beaucoup plus bas, propre à chaque titulaire.
 *
 * Le compteur est celui des ÉCHECS : une saisie correcte l'efface, un usage
 * normal ne s'épuise donc jamais.
 */
const FENETRE_MS = 15 * 60_000;

interface Seau {
  compte: number;
  debut: number;
}

const seaux = new Map<string, Seau>();
/** Filet anti-fuite mémoire : au-delà, on purge tout (perdre des compteurs vaut mieux que saturer). */
const TAILLE_MAX = 20_000;

function seau(cle: string): Seau {
  const now = Date.now();
  const existant = seaux.get(cle);
  if (existant && now - existant.debut < FENETRE_MS) return existant;
  if (seaux.size > TAILLE_MAX) seaux.clear();
  const frais: Seau = { compte: 0, debut: now };
  seaux.set(cle, frais);
  return frais;
}

/** true = il reste des essais. L'incrément a lieu ici, AVANT le traitement. */
function consommerEssai(userId: string, nom: string, max: number): boolean {
  const s = seau(`${nom}|${userId}`);
  if (s.compte >= max) return false;
  s.compte += 1;
  return true;
}

function effacerEssais(userId: string, nom: string) {
  seaux.delete(`${nom}|${userId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Journal
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Trace d'une action faite par le CLIENT lui-même (voir routes/profile.ts) :
 * l'acteur est le système agissant pour le titulaire, d'où actorType SYSTEM.
 * N'échoue jamais : le changement est déjà acquis en base.
 */
async function journaliser(
  app: FastifyInstance,
  userId: string,
  action: string,
  meta?: Record<string, unknown>
) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        action,
        entityType: "User",
        entityId: userId,
        meta: meta as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (err) {
    app.log.error({ err, action, userId }, "Écriture du journal d'audit impossible");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation des entrées
// ─────────────────────────────────────────────────────────────────────────────

const codeSchema = z.object({
  // Longueur généreuse : la normalisation retire ensuite espaces et tirets, et
  // un code de secours (« ABCDE-FGHIJ ») passe par le même champ à la désactivation.
  code: z.string().trim().min(4, "Code requis").max(32, "Code invalide"),
});

/**
 * PREUVE FORTE : le mot de passe ET un code valide, jamais l'un sans l'autre.
 *
 * Exigée par toute opération qui touche au second facteur lui-même (régénérer
 * les codes de secours, enrôler une nouvelle application). Un jeton emprunté ne
 * doit pas suffire à réémettre les codes de secours d'un compte — celui qui les
 * obtient peut se connecter sans le téléphone du titulaire.
 */
const preuveForteSchema = z.object({
  password: z.string().min(1, "Mot de passe requis"),
  code: z.string().trim().min(4, "Code requis").max(32, "Code invalide"),
});

/** Le jeton d'enrôlement voyage dans le corps : ces routes n'ont pas de session. */
const jetonSchema = z
  .string()
  .trim()
  .min(1, "Session d'enrôlement manquante")
  // Borné : un « jeton » de plusieurs mégaoctets ne doit pas être vérifié.
  .max(4096, "Session d'enrôlement invalide");

const enrolementStartSchema = z.object({ enrollToken: jetonSchema });

const enrolementConfirmSchema = z.object({
  enrollToken: jetonSchema,
  code: z.string().trim().min(4, "Code requis").max(32, "Code invalide"),
});

const reconfigurationConfirmSchema = z.object({
  ticket: jetonSchema,
  code: z.string().trim().min(4, "Code requis").max(32, "Code invalide"),
});

/**
 * POSER le second facteur exige le mot de passe, exactement comme le RETIRER.
 *
 * L'asymétrie précédente était dangereuse : un jeton emprunté (poste partagé
 * resté ouvert, téléphone non verrouillé) suffisait à enrôler l'application
 * d'authentification de l'ATTAQUANT sur le compte de la victime. Celle-ci, qui
 * n'a alors ni le secret ni les codes de secours, ne pouvait plus ni se
 * connecter ni désactiver — la désactivation réclamant un code valide.
 */
const setupSchema = z.object({
  password: z.string().min(1, "Mot de passe requis"),
});

const pinSchema = z.object({
  password: z.string().min(1, "Mot de passe requis"),
  pin: z
    .string()
    .trim()
    .regex(/^[0-9]+$/, "Le code PIN ne contient que des chiffres")
    .min(6, "Le code PIN doit comporter au moins 6 chiffres")
    .max(12, "Le code PIN ne doit pas dépasser 12 chiffres"),
});

/**
 * PIN TRIVIAUX : refusés, et c'est le contrôle qui compte le plus ici.
 *
 * Un PIN de 6 chiffres, c'est un million de possibilités — mais l'immense
 * majorité des gens en choisissent une poignée. Sur les jeux de PIN réels
 * publiés, « 123456 » et « 111111 » à eux seuls couvrent plusieurs pour cent des
 * codes. Comme ce PIN confirme des connexions depuis un AUTRE appareil, en
 * laisser choisir un devinable reviendrait à n'avoir aucune confirmation.
 *
 * ⚠️ LA LISTE ET LES QUATRE CONTRÔLES ONT DÉMÉNAGÉ dans lib/codeSecret.ts, et
 * ils n'ont pas été copiés : le CODE DE CONNEXION à six chiffres
 * (routes/auth.ts) applique exactement les mêmes. Deux copies auraient divergé à
 * la première mise à jour, et le PIN serait devenu plus exigeant que le code de
 * connexion — ou l'inverse — sans que personne ne le remarque. Ne pas les
 * réintroduire ici.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/** Sélection commune : jamais passwordHash au-delà de ce qui est strictement utile. */
const CHAMPS = {
  id: true,
  email: true,
  /// Sert à personnaliser l'alerte de sécurité envoyée au titulaire. Ce n'est
  /// pas un secret : la projection reste volontairement pauvre par ailleurs.
  firstName: true,
  passwordHash: true,
  totpSecretEncrypted: true,
  totpEnabledAt: true,
  totpBackupCodesHashed: true,
  /**
   * DISPENSE accordée par la banque. Lue ici pour DIRE la vérité au titulaire
   * (« obligatoire » ci-dessous n'est plus une constante) et pour l'ÉTEINDRE
   * dès qu'il repose lui-même un second facteur. Ce n'est pas un secret.
   */
  totpExemptedAt: true,
  pinHash: true,
  pinUpdatedAt: true,
} as const;

async function chargerTitulaire(request: FastifyRequest) {
  return prisma.user.findUnique({ where: { id: request.auth!.sub }, select: CHAMPS });
}

/**
 * Réglages du TITULAIRE CONNECTÉ. Encapsulé dans sa propre portée : le
 * `requireClient` posé ici ne déborde jamais sur les routes d'enrôlement forcé,
 * qui s'adressent justement à quelqu'un qui n'a pas encore de session.
 */
async function routesTitulaire(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * État des réglages de sécurité. Volontairement pauvre : des booléens, des
   * dates et un compteur. Aucun secret, aucune empreinte.
   */
  app.get("/api/client/security", async (request, reply) => {
    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    return reply.send({
      deuxFacteurs: {
        active: user.totpEnabledAt !== null,
        activeeLe: user.totpEnabledAt,
        /**
         * PLUS UNE CONSTANTE — et c'est le point à ne pas rater en relisant.
         *
         * Cette valeur était écrite `true` en dur, ce qui était vrai tant que la
         * connexion exigeait un second facteur de TOUT LE MONDE. Depuis qu'un
         * conseiller peut dispenser un dossier (routes/adminSecurity.ts), une
         * constante mentirait à l'écran du titulaire dispensé : elle lui
         * annoncerait une obligation qui, pour lui, n'existe plus — et
         * l'écran lui cacherait le bouton qui la lui rendrait.
         *
         * L'expression est la MÊME que celle de la connexion
         * (`totpExemptedAt !== null` dans routes/auth.ts), lue à la source.
         */
        obligatoire: user.totpExemptedAt === null,
        /** Depuis quand la banque le dispense. `null` = aucune dispense. */
        dispenseeLe: user.totpExemptedAt,
        // Un enrôlement commencé puis abandonné : le front peut proposer de reprendre.
        enrolementEnCours: user.totpEnabledAt === null && user.totpSecretEncrypted !== null,
      },
      pin: {
        defini: user.pinHash !== null,
        misAJourLe: user.pinUpdatedAt,
      },
      codesDeSecours: {
        restants:
          user.totpEnabledAt === null ? 0 : compterCodesSecoursRestants(user.totpBackupCodesHashed),
        total: NOMBRE_CODES_SECOURS,
      },
    });
  });

  /**
   * Étape 1 de l'enrôlement : un secret PROVISOIRE, son URI otpauth et son QR.
   *
   * Le secret est chiffré au repos dès cette écriture (lib/crypto.ts) : une
   * lecture de la base ne suffit jamais à fabriquer les codes d'un client.
   * Il n'active RIEN — c'est /totp/enable, et la preuve qu'il exige, qui active.
   *
   * Rejouable : chaque appel écrase le secret provisoire précédent. Un client qui
   * a fermé sa page avant de confirmer recommence proprement, sans blocage.
   *
   * ⚠️ CETTE ROUTE ÉTAIT MORTE, ELLE NE L'EST PLUS. Tant que le second facteur
   * était exigé de tous, aucune session ne pouvait exister sans lui : elle
   * répondait donc 409 à tout le monde et aucun écran ne l'appelait. Elle est
   * désormais LE chemin par lequel un titulaire DISPENSÉ réarme lui-même sa
   * double authentification (client-app/profile.html) — c'est ce qui rend la
   * dispense réversible du côté du titulaire, sans passer par un conseiller.
   *
   * Elle exige le MOT DE PASSE, et ce n'est pas gratuit pour un dispensé qui
   * entre par ses six chiffres et l'aurait oublié : il ne peut alors pas réarmer
   * seul. Ce n'est pas une impasse — son conseiller peut RETIRER la dispense
   * (2fa/require), et l'enrôlement forcé qui reprend alors, lui, ne demande
   * aucun mot de passe : le jeton d'enrôlement vient de la connexion elle-même.
   */
  app.post("/api/client/security/totp/setup", async (request, reply) => {
    const parsed = setupSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    // Le mot de passe est éprouvé ICI, avant toute écriture : un jeton seul ne
    // pose pas de second facteur. Compteur d'échecs propre à cette route.
    if (!consommerEssai(user.id, "totp-setup", 5)) {
      return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      await journaliser(app, user.id, "CLIENT_2FA_SETUP_FAILED", { motif: "mot de passe" });
      return reply.code(400).send({ error: "Mot de passe incorrect" });
    }
    effacerEssais(user.id, "totp-setup");

    if (user.totpEnabledAt !== null) {
      return reply.code(409).send({
        error:
          "La double authentification est déjà active. Désactivez-la d'abord si vous souhaitez " +
          "enrôler une nouvelle application.",
      });
    }

    const secret = genererSecretTotp();
    const issuer = await nomPourAuthentificateur(user.id);
    const uri = construireUriOtpauth({ secret, label: user.email, issuer });

    let qr: string | null = null;
    try {
      qr = await qrCodeDataUrl(uri);
    } catch (err) {
      // Le QR est un confort : le secret en clair et l'URI suffisent à enrôler
      // l'application à la main. On ne fait pas échouer l'enrôlement pour une image.
      app.log.error({ err }, "Génération du QR code TOTP impossible");
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEncrypted: encryptSecret(secret), totpEnabledAt: null },
    });
    // Un enrôlement qui reprend à zéro remet aussi le compteur d'essais à zéro.
    effacerEssais(user.id, "totp-enable");
    await journaliser(app, user.id, "CLIENT_2FA_SETUP_STARTED");

    return reply.send({
      // Montré UNE fois, pendant que le secret est provisoire : c'est ce que le
      // client recopie dans son application s'il ne peut pas scanner le QR.
      secret,
      otpauthUri: uri,
      qrDataUrl: qr,
      issuer,
      compte: user.email,
      message:
        "Scannez ce QR code dans votre application d'authentification, puis saisissez le code " +
        "à 6 chiffres qu'elle affiche pour confirmer l'activation.",
    });
  });

  /**
   * Étape 2 : le client prouve qu'il lit les codes, et SEULEMENT ALORS on active.
   * Les codes de secours sont rendus ICI, une seule fois — ils ne sont stockés
   * qu'en empreinte et ne pourront jamais être réaffichés.
   */
  app.post("/api/client/security/totp/enable", async (request, reply) => {
    const parsed = codeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    if (user.totpEnabledAt !== null) {
      return reply.code(409).send({ error: "La double authentification est déjà active." });
    }
    if (!user.totpSecretEncrypted) {
      return reply
        .code(400)
        .send({ error: "Aucun enrôlement en cours. Recommencez depuis « Activer »." });
    }

    if (!consommerEssai(user.id, "totp-enable", 10)) {
      return reply.code(429).send({
        error: "Trop de codes erronés. Réessayez dans 15 minutes, ou recommencez l'enrôlement.",
      });
    }

    const secret = decryptSecret(user.totpSecretEncrypted);
    if (!secret) {
      // Chiffré illisible (clé changée, valeur abîmée) : on repart proprement
      // plutôt que de laisser un état dont le client ne peut plus sortir.
      await prisma.user.update({
        where: { id: user.id },
        data: { totpSecretEncrypted: null },
      });
      return reply
        .code(400)
        .send({ error: "Enrôlement illisible. Recommencez depuis « Activer »." });
    }

    if (!(await verifierCodeTotp(secret, parsed.data.code))) {
      await journaliser(app, user.id, "CLIENT_2FA_ENABLE_FAILED");
      return reply.code(400).send({
        error:
          "Code incorrect. Vérifiez l'heure de votre téléphone, puis saisissez le code affiché " +
          "à cet instant.",
      });
    }

    const etaitDispense = user.totpExemptedAt !== null;

    const codes = genererCodesSecours();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpEnabledAt: new Date(),
        totpBackupCodesHashed: serialiserCodesSecours(codes.stockes),
        /* ═══════════════════════════════════════════════════════════════════
           LA DISPENSE S'ÉTEINT ICI — dans la MÊME écriture que l'activation.

           C'est CE QUI REND LE RÉARMEMENT PAR LE TITULAIRE RÉEL, et pas
           décoratif : sans cette ligne, la dispense survivrait sous le second
           facteur qu'il vient de poser. Elle serait dormante — la connexion
           lirait `totpEnabledAt` d'abord et rien ne changerait à l'instant —
           mais elle ressurgirait EN SILENCE le jour où un conseiller réarme le
           compte (perte de téléphone) : `totpEnabledAt` repasserait à null, la
           dispense se réveillerait, et le titulaire entrerait avec un seul
           secret sans que personne ne l'ait décidé ce jour-là.

           Écrire les deux ensemble supprime cet état dormant : dispensé ET
           second facteur actif n'existe pas. Le prix, à dire à l'écran avant le
           clic : en activant, le titulaire RENONCE à sa dispense ; seul un
           conseiller pourra la lui rendre.
           ═══════════════════════════════════════════════════════════════════ */
        totpExemptedAt: null,
      },
    });
    effacerEssais(user.id, "totp-enable");

    await notify(
      user.id,
      "SECURITY",
      "Double authentification activée",
      "Votre espace client demande désormais un code à usage unique à chaque connexion. " +
        (etaitDispense
          ? "Votre banque vous en avait dispensé : cette dispense prend fin, puisque vous venez " +
            "d'enrôler vous-même une application. Pour en bénéficier de nouveau, il faudra en " +
            "faire la demande à votre conseiller. "
          : "") +
        "Si vous n'êtes pas à l'origine de cette activation, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_ENABLED", { finDeDispense: etaitDispense });

    return reply.send({
      ok: true,
      // Rendus UNE SEULE FOIS. Ils ne sont stockés qu'en empreinte SHA-256.
      codesDeSecours: codes.enClair,
      message:
        "Double authentification activée. Conservez ces codes de secours en lieu sûr : ils ne " +
        "seront plus jamais affichés, et chacun ne sert qu'une fois.",
    });
  });

  /**
   * DÉSACTIVATION EN LIBRE-SERVICE : ELLE N'EXISTE TOUJOURS PAS.
   *
   * Une dispense EXISTE désormais (routes/adminSecurity.ts), mais elle
   * s'accorde, elle ne se prend pas : un conseiller identifie le titulaire,
   * écrit un motif, l'action est tracée et le titulaire notifié. Ouvrir ici un
   * bouton « désactiver » retirerait tout cela d'un coup — et surtout, la
   * session qui appuierait sur ce bouton pourrait être celle d'un intrus, qui
   * s'offrirait ainsi la suppression du seul obstacle qui le gênait encore.
   *
   * La route est CONSERVÉE — et répond 409 avec une explication — parce qu'un
   * onglet resté ouvert sur l'ancienne page continue de l'appeler : mieux vaut
   * une phrase compréhensible qu'un 404 muet, et cela reste une trace lisible
   * dans le journal si quelqu'un insiste.
   */
  app.post("/api/client/security/totp/disable", async (request, reply) => {
    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });
    await journaliser(app, user.id, "CLIENT_2FA_DISABLE_REFUSED");
    /* Le titulaire DÉJÀ dispensé n'a, par construction, aucun second facteur
       actif (l'activation éteint la dispense) : lui répondre « elle ne peut pas
       être désactivée » l'enverrait chercher un réglage qui n'existe pas sur
       son compte. On lui dit son état réel. */
    if (user.totpExemptedAt !== null) {
      return reply.code(409).send({
        error:
          "Votre banque vous a dispensé de la double authentification : il n'y a rien à " +
          "désactiver sur votre compte. Vous pouvez, quand vous le souhaitez, l'activer " +
          "vous-même depuis cette page — c'est vivement conseillé.",
      });
    }
    return reply.code(409).send({
      error:
        "La double authentification ne se retire pas depuis cet écran. Si vous changez de " +
        "téléphone, utilisez « Enrôler une nouvelle application ». Si vous avez perdu votre " +
        "téléphone et vos codes de secours, contactez votre conseiller : il réarmera votre " +
        "compte après vous avoir identifié. Et si vous ne souhaitez plus l'utiliser du tout, " +
        "lui seul peut vous en dispenser, après vous avoir identifié.",
    });
  });

  /**
   * RÉGÉNÉRER LES CODES DE SECOURS.
   *
   * Ils sont à usage unique et ne sont montrés qu'une fois : un client qui les a
   * consommés, perdus, ou qui les soupçonne d'avoir été vus doit pouvoir en
   * réémettre — sinon la seule issue à la perte du téléphone se referme peu à peu.
   *
   * Mot de passe ET code valide : celui qui obtient ces huit codes peut se
   * connecter sans le téléphone du titulaire. Un jeton emprunté ne doit donc pas
   * suffire. Les anciens codes sont TOUS invalidés par l'écriture : régénérer
   * n'ajoute pas des codes, il les remplace.
   */
  app.post("/api/client/security/totp/backup-codes", async (request, reply) => {
    const parsed = preuveForteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });
    if (user.totpEnabledAt === null) {
      return reply.code(409).send({
        error: "Aucune application d'authentification n'est enrôlée sur ce compte.",
      });
    }

    if (!consommerEssai(user.id, "backup-codes", 5)) {
      return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      await journaliser(app, user.id, "CLIENT_2FA_BACKUP_REGEN_FAILED", { motif: "mot de passe" });
      return reply.code(400).send({ error: "Mot de passe incorrect" });
    }

    const secret = decryptSecret(user.totpSecretEncrypted);
    const codeTotpValide = secret ? await verifierCodeTotp(secret, parsed.data.code) : false;
    // Un code de SECOURS est accepté : c'est le cas du client dont le téléphone
    // est cassé et qui veut refaire une liste avant de tout perdre. Inutile
    // d'écrire sa consommation : l'écriture qui suit remplace toute la liste.
    const codeDeSecoursValide =
      !codeTotpValide &&
      consommerCodeSecours(user.totpBackupCodesHashed, parsed.data.code) !== null;

    if (!codeTotpValide && !codeDeSecoursValide) {
      await journaliser(app, user.id, "CLIENT_2FA_BACKUP_REGEN_FAILED", { motif: "code" });
      return reply.code(400).send({
        error: "Code incorrect. Saisissez le code de votre application, ou un code de secours.",
      });
    }
    effacerEssais(user.id, "backup-codes");

    const codes = genererCodesSecours();
    await prisma.user.update({
      where: { id: user.id },
      data: { totpBackupCodesHashed: serialiserCodesSecours(codes.stockes) },
    });

    await notify(
      user.id,
      "SECURITY",
      "Nouveaux codes de secours",
      "Une nouvelle liste de codes de secours vient d'être émise pour votre compte. Les codes " +
        "précédents ne fonctionnent plus. Si vous n'êtes pas à l'origine de cette demande, " +
        "changez votre mot de passe sans attendre et contactez votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_BACKUP_REGENERATED", {
      avecCodeDeSecours: !codeTotpValide,
    });

    return reply.send({
      ok: true,
      codesDeSecours: codes.enClair,
      message:
        "Nouveaux codes de secours émis. Les anciens ne fonctionnent plus. Conservez ceux-ci en " +
        "lieu sûr : ils ne seront plus jamais affichés, et chacun ne sert qu'une fois.",
    });
  });

  /**
   * CHANGEMENT DE TÉLÉPHONE — étape 1 : un nouveau secret, pas encore actif.
   *
   * Le secret en place n'est PAS touché : tant que le client n'a pas prouvé qu'il
   * lit les codes de la nouvelle application, sa connexion continue de fonctionner
   * avec l'ancienne. Abandonner l'opération à mi-chemin ne coûte donc rien — c'est
   * la propriété qui empêche cette page d'enfermer quelqu'un dehors.
   *
   * Le nouveau secret repart au client dans un billet signé (voir plus haut) et
   * non en base : la colonne totpSecretEncrypted porte le secret ACTIF.
   */
  app.post("/api/client/security/totp/reconfigure/start", async (request, reply) => {
    const parsed = preuveForteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });
    if (user.totpEnabledAt === null) {
      return reply.code(409).send({
        error: "Aucune application n'est enrôlée sur ce compte : il n'y a rien à reconfigurer.",
      });
    }

    if (!consommerEssai(user.id, "reconfigure", 5)) {
      return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      await journaliser(app, user.id, "CLIENT_2FA_RECONFIGURE_FAILED", { motif: "mot de passe" });
      return reply.code(400).send({ error: "Mot de passe incorrect" });
    }

    const ancienSecret = decryptSecret(user.totpSecretEncrypted);
    const codeTotpValide = ancienSecret
      ? await verifierCodeTotp(ancienSecret, parsed.data.code)
      : false;

    // Le code de secours est le cas NORMAL ici : un client qui change de téléphone
    // parce qu'il a perdu l'ancien n'a plus d'application pour produire un code.
    // Sa consommation est donc écrite pour de bon, avant toute suite.
    let parCodeDeSecours = false;
    if (!codeTotpValide) {
      const restants = consommerCodeSecours(user.totpBackupCodesHashed, parsed.data.code);
      if (restants === null) {
        await journaliser(app, user.id, "CLIENT_2FA_RECONFIGURE_FAILED", { motif: "code" });
        return reply.code(400).send({
          error:
            "Code incorrect. Saisissez le code de votre application actuelle, ou l'un de vos " +
            "codes de secours. Si vous n'avez plus ni l'une ni les autres, contactez votre " +
            "conseiller : il réarmera votre compte.",
        });
      }
      await prisma.user.update({
        where: { id: user.id },
        data: { totpBackupCodesHashed: restants },
      });
      parCodeDeSecours = true;
    }
    effacerEssais(user.id, "reconfigure");

    const nouveauSecret = genererSecretTotp();
    const issuer = await nomPourAuthentificateur(user.id);
    const uri = construireUriOtpauth({ secret: nouveauSecret, label: user.email, issuer });

    let qr: string | null = null;
    try {
      qr = await qrCodeDataUrl(uri);
    } catch (err) {
      app.log.error({ err }, "Génération du QR code TOTP impossible (reconfiguration)");
    }

    await journaliser(app, user.id, "CLIENT_2FA_RECONFIGURE_STARTED", {
      avecCodeDeSecours: parCodeDeSecours,
    });

    return reply.send({
      secret: nouveauSecret,
      otpauthUri: uri,
      qrDataUrl: qr,
      issuer,
      compte: user.email,
      // Rendu tel quel à l'étape 2. Il porte le nouveau secret CHIFFRÉ et signé.
      ticket: signerBilletReconfiguration({
        sub: user.id,
        tv: request.auth!.tv ?? 0,
        sec: encryptSecret(nouveauSecret),
      }),
      message:
        "Scannez ce QR code dans votre NOUVELLE application, puis saisissez le code qu'elle " +
        "affiche. Votre ancienne application reste valable tant que vous n'avez pas confirmé.",
    });
  });

  /** Changement de téléphone — étape 2 : la bascule, et de nouveaux codes de secours. */
  app.post("/api/client/security/totp/reconfigure/confirm", async (request, reply) => {
    const parsed = reconfigurationConfirmSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    const billet = lireBilletReconfiguration(parsed.data.ticket);
    // Le billet est lié à SON titulaire : présenté avec la session de quelqu'un
    // d'autre, il ne vaut rien. Sans ce contrôle, un billet capté enrôlerait
    // l'application de son porteur sur le compte d'un tiers.
    if (!billet || billet.sub !== user.id || billet.tv !== (request.auth!.tv ?? 0)) {
      return reply.code(400).send({
        error: "Enrôlement expiré. Recommencez depuis « Enrôler une nouvelle application ».",
      });
    }

    if (!consommerEssai(user.id, "reconfigure-confirm", 10)) {
      return reply.code(429).send({
        error: "Trop de codes erronés. Réessayez dans 15 minutes, ou recommencez l'enrôlement.",
      });
    }

    const nouveauSecret = decryptSecret(billet.sec);
    if (!nouveauSecret) {
      return reply.code(400).send({
        error: "Enrôlement illisible. Recommencez depuis « Enrôler une nouvelle application ».",
      });
    }
    if (!(await verifierCodeTotp(nouveauSecret, parsed.data.code))) {
      await journaliser(app, user.id, "CLIENT_2FA_RECONFIGURE_CODE_FAILED");
      return reply.code(400).send({
        error:
          "Code incorrect. Vérifiez l'heure de votre téléphone, puis saisissez le code affiché " +
          "à cet instant par la nouvelle application.",
      });
    }
    effacerEssais(user.id, "reconfigure-confirm");

    // La bascule et les nouveaux codes de secours en une seule écriture : le
    // compte ne passe jamais par un état où l'ancienne liste couvrirait le
    // nouveau secret.
    const codes = genererCodesSecours();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEncrypted: billet.sec,
        totpEnabledAt: new Date(),
        totpBackupCodesHashed: serialiserCodesSecours(codes.stockes),
      },
    });

    await notify(
      user.id,
      "SECURITY",
      "Nouvelle application d'authentification",
      "Votre espace client demande désormais les codes de la nouvelle application que vous venez " +
        "d'enrôler ; l'ancienne ne fonctionne plus, et vos anciens codes de secours non plus. " +
        "Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_RECONFIGURED");
    // Alerte au titulaire, non attendue : le ré-enrôlement est déjà écrit.
    alerterSecuriteParEmail(
      user.email,
      user.firstName,
      "Nouvelle application d'authentification enrôlée",
      { appareil: request.headers["user-agent"], adresseIp: request.ip }
    );
    notifierTelegram("securite", "Changement d'application d'authentification", [
      { label: "Client", valeur: `${user.email}` },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Le second facteur du compte a été ré-enrôlé sur un nouvel appareil.",
    ]);

    return reply.send({
      ok: true,
      codesDeSecours: codes.enClair,
      message:
        "Nouvelle application enrôlée. Vos anciens codes de secours sont annulés : conservez " +
        "ceux-ci en lieu sûr, ils ne seront plus jamais affichés.",
    });
  });

  /**
   * Code PIN de confirmation des connexions par QR code.
   *
   * Ce n'est PAS un mot de passe de connexion : à lui seul il n'ouvre aucune
   * session. Il ne sert qu'à confirmer, depuis le téléphone DÉJÀ connecté, une
   * demande de connexion venue d'un autre appareil. Le mot de passe est exigé
   * pour le poser ou le changer : un jeton volé ne doit pas permettre de
   * se fabriquer un PIN complice.
   */
  app.put("/api/client/security/pin", async (request, reply) => {
    const parsed = pinSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { password, pin } = parsed.data;

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    if (!consommerEssai(user.id, "pin", 5)) {
      return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }

    if (!(await verifyPassword(password, user.passwordHash))) {
      await journaliser(app, user.id, "CLIENT_PIN_SET_FAILED", { motif: "mot de passe" });
      return reply.code(400).send({ error: "Mot de passe incorrect" });
    }
    effacerEssais(user.id, "pin");

    if (pinTropDevinable(pin)) {
      return reply.code(400).send({
        error:
          "Ce code est trop simple à deviner. Évitez les chiffres identiques (000000), " +
          "les suites (123456) et les motifs répétés (121212).",
      });
    }
    // Le PIN ne doit pas être le mot de passe : sinon confirmer une connexion par
    // QR revient à taper son mot de passe sur un écran qu'un tiers peut filmer.
    if (await verifyPassword(pin, user.passwordHash)) {
      return reply
        .code(400)
        .send({ error: "Le code PIN doit être différent de votre mot de passe." });
    }

    const premierPin = user.pinHash === null;
    await prisma.user.update({
      where: { id: user.id },
      data: { pinHash: await hashPassword(pin), pinUpdatedAt: new Date() },
    });

    await notify(
      user.id,
      "SECURITY",
      premierPin ? "Code PIN défini" : "Code PIN modifié",
      "Votre code PIN de confirmation des connexions par QR code vient d'être " +
        (premierPin ? "défini" : "modifié") +
        ". Il ne sert qu'à confirmer, depuis cet appareil, une connexion demandée sur un " +
        "ordinateur. Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement " +
        "votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, premierPin ? "CLIENT_PIN_SET" : "CLIENT_PIN_CHANGED");

    return reply.send({
      ok: true,
      message: premierPin
        ? "Code PIN défini. Il vous sera demandé pour confirmer les connexions par QR code."
        : "Code PIN modifié.",
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// ENRÔLEMENT FORCÉ — le chemin qu'empruntera TOUTE la clientèle existante
// ─────────────────────────────────────────────────────────────────────────────

/** Ce qu'on lit du titulaire pendant l'enrôlement : rien de plus que nécessaire. */
const CHAMPS_ENROLEMENT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  status: true,
  tokenVersion: true,
  totpSecretEncrypted: true,
  totpEnabledAt: true,
} as const;

interface RefusEnrolement {
  code: number;
  message: string;
}

/**
 * Vérifie le jeton d'enrôlement et rend le titulaire, ou le refus à renvoyer.
 *
 * Un jeton expiré, forgé, d'une autre nature, émis avant un changement de mot de
 * passe, ou visant un compte qui n'est plus actif donnent tous EXACTEMENT la même
 * réponse : rien à apprendre sur l'existence ou l'état d'un compte.
 */
async function titulaireDuJeton(jeton: string) {
  const expire: RefusEnrolement = {
    code: 401,
    message:
      "Votre session d'activation a expiré. Reprenez la connexion depuis votre numéro client " +
      "et votre mot de passe.",
  };

  const charge = lireJetonEnrolement(jeton);
  if (!charge) return { user: null, refus: expire };

  const user = await prisma.user.findUnique({
    where: { id: charge.sub },
    select: CHAMPS_ENROLEMENT,
  });

  if (!user || user.status !== "ACTIVE") return { user: null, refus: expire };
  // Mot de passe changé entre la connexion et l'activation : le jeton tombe avec
  // les sessions, exactement comme le défi de la seconde étape de connexion.
  if (charge.tv !== user.tokenVersion) return { user: null, refus: expire };

  if (user.totpEnabledAt !== null) {
    return {
      user: null,
      refus: {
        code: 409,
        message:
          "La double authentification est déjà active sur ce compte. Connectez-vous normalement : " +
          "votre application vous donnera le code à saisir.",
      },
    };
  }

  return { user, refus: null };
}

/**
 * Routes de l'enrôlement forcé. AUCUN requireClient : elles s'adressent
 * précisément à quelqu'un qui n'a pas encore de session, et n'acceptent que le
 * jeton d'enrôlement — qui, lui, n'ouvre aucune autre route de la banque.
 */
async function routesEnrolementForce(app: FastifyInstance) {
  /**
   * Étape 1 : le secret provisoire et son QR code.
   *
   * Rejouable sans dommage : chaque appel écrase le secret provisoire précédent.
   * Un client qui recharge sa page, ou qui reprend le lendemain avec un nouveau
   * jeton, repart proprement — rien n'est activé tant que l'étape 2 n'a pas
   * prouvé qu'il lit bien les codes.
   */
  app.post("/api/client/security/enroll/start", async (request, reply) => {
    const parsed = enrolementStartSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const resultat = await titulaireDuJeton(parsed.data.enrollToken);
    if (resultat.refus) {
      return reply.code(resultat.refus.code).send({ error: resultat.refus.message });
    }
    const { user } = resultat;

    // Compteur par titulaire, en plus des règles d'IP de lib/authRateLimit.ts :
    // regénérer des secrets en rafale n'a aucun usage légitime.
    if (!consommerEssai(user.id, "enroll-start", 10)) {
      return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }

    const secret = genererSecretTotp();
    const issuer = await nomPourAuthentificateur(user.id);
    const uri = construireUriOtpauth({ secret, label: user.email, issuer });

    let qr: string | null = null;
    try {
      qr = await qrCodeDataUrl(uri);
    } catch (err) {
      // Le QR n'est qu'un confort : la clé en clair suffit à enrôler à la main.
      // On ne bloque pas l'activation d'un client pour une image manquante.
      app.log.error({ err }, "Génération du QR code TOTP impossible (enrôlement forcé)");
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEncrypted: encryptSecret(secret), totpEnabledAt: null },
    });
    effacerEssais(user.id, "enroll-confirm");
    await journaliser(app, user.id, "CLIENT_2FA_ENROLLMENT_STARTED");

    return reply.send({
      secret,
      otpauthUri: uri,
      qrDataUrl: qr,
      issuer,
      compte: user.email,
      prenom: user.firstName,
      message:
        "Scannez ce QR code dans votre application d'authentification, puis saisissez le code à " +
        "6 chiffres qu'elle affiche.",
    });
  });

  /**
   * Étape 2 : la preuve, l'activation, les codes de secours — puis la session.
   *
   * C'est ICI, et nulle part ailleurs, que naît la session d'un client qui
   * n'avait pas de second facteur. L'ordre des écritures compte : l'activation
   * est enregistrée AVANT que le jeton ne soit émis, si bien qu'un incident
   * entre les deux laisse un compte protégé, jamais un compte ouvert sans
   * protection.
   */
  app.post("/api/client/security/enroll/confirm", async (request, reply) => {
    const parsed = enrolementConfirmSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const resultat = await titulaireDuJeton(parsed.data.enrollToken);
    if (resultat.refus) {
      return reply.code(resultat.refus.code).send({ error: resultat.refus.message });
    }
    const { user } = resultat;

    if (!user.totpSecretEncrypted) {
      return reply.code(400).send({
        error: "Aucune activation en cours. Rechargez la page pour obtenir un nouveau QR code.",
      });
    }

    if (!consommerEssai(user.id, "enroll-confirm", 10)) {
      return reply.code(429).send({
        error:
          "Trop de codes erronés. Réessayez dans 15 minutes : votre application affiche un " +
          "nouveau code toutes les 30 secondes, saisissez celui qui est visible à l'instant où " +
          "vous validez.",
      });
    }

    const secret = decryptSecret(user.totpSecretEncrypted);
    if (!secret) {
      // Chiffré illisible : on repart proprement plutôt que de laisser le client
      // dans un état dont il ne peut pas sortir.
      await prisma.user.update({
        where: { id: user.id },
        data: { totpSecretEncrypted: null },
      });
      return reply.code(400).send({
        error: "Activation illisible. Rechargez la page pour obtenir un nouveau QR code.",
      });
    }

    if (!(await verifierCodeTotp(secret, parsed.data.code))) {
      await journaliser(app, user.id, "CLIENT_2FA_ENROLLMENT_CODE_FAILED");
      return reply.code(400).send({
        error:
          "Code incorrect. Vérifiez que l'heure de votre téléphone est réglée automatiquement, " +
          "puis saisissez le code affiché à cet instant.",
      });
    }

    const codes = genererCodesSecours();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpEnabledAt: new Date(),
        totpBackupCodesHashed: serialiserCodesSecours(codes.stockes),
        /* Même règle qu'à /totp/enable : toute écriture qui ACTIVE un second
           facteur éteint la dispense, pour qu'elle ne dorme jamais sous elle.
           Ce chemin-ci n'est pas censé être atteignable par un titulaire
           dispensé (la connexion ne lui remet plus de jeton d'enrôlement, et
           l'octroi de la dispense fait tomber ceux qui étaient en vol) : la
           ligne est là pour que l'invariant tienne sans dépendre de ce
           raisonnement, si un jour la connexion change. */
        totpExemptedAt: null,
      },
    });
    effacerEssais(user.id, "enroll-confirm");
    effacerEssais(user.id, "enroll-start");

    await notify(
      user.id,
      "SECURITY",
      "Double authentification activée",
      "Votre espace client demande désormais, à chaque connexion, le code à usage unique de " +
        "votre application d'authentification. Conservez vos codes de secours : ils sont la " +
        "seule façon d'entrer si vous perdez votre téléphone. Si vous n'êtes pas à l'origine de " +
        "cette activation, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_ENROLLMENT_COMPLETED");
    // Alerte au titulaire, non attendue : l'activation est déjà écrite.
    alerterSecuriteParEmail(user.email, user.firstName, "Double authentification activée", {
      appareil: request.headers["user-agent"],
      adresseIp: request.ip,
    });
    notifierTelegram("securite", "Second facteur activé (enrôlement obligatoire)", [
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
    ]);

    // La session, enfin. Elle porte le tokenVersion courant : elle tombera avec
    // les autres au prochain changement de mot de passe.
    const token = signToken({ sub: user.id, role: "CLIENT", tv: user.tokenVersion });
    // Les pages s'authentifient par le cookie : sans lui, retour à la connexion.
    setAuthCookies(reply, token);

    return reply.send({
      ok: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
      },
      // Rendus UNE SEULE FOIS : ils ne sont stockés qu'en empreinte SHA-256.
      codesDeSecours: codes.enClair,
      message:
        "Double authentification activée. Conservez ces codes de secours en lieu sûr : ils ne " +
        "seront plus jamais affichés, et chacun ne sert qu'une fois.",
    });
  });
}

/** Nom sous lequel le compte apparaît dans l'application d'authentification. */
async function nomPourAuthentificateur(userId: string): Promise<string> {
  const banque = await banqueDuClient(userId);
  if (banque) return nomDeMarque(banque).full;
  const setting = await getSiteSetting();
  return `${setting.brandPrefix}${setting.brandSuffix}`;
}

/**
 * Assemblage : deux portées ENCAPSULÉES, et c'est volontaire.
 *
 * `routesTitulaire` pose un `requireClient` qui, sans encapsulation, s'appliquerait
 * aussi aux routes d'enrôlement — lesquelles s'adressent justement à quelqu'un qui
 * n'a pas encore de session : elles auraient répondu 401 à tout le monde, et la
 * clientèle existante serait restée définitivement dehors.
 */
export async function securityRoutes(app: FastifyInstance) {
  await app.register(routesEnrolementForce);
  await app.register(routesTitulaire);
}
