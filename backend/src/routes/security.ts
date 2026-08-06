import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireClient, hashPassword, verifyPassword } from "../lib/auth.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import { notify } from "../lib/notifications.js";
import { getSiteSetting } from "../lib/siteConfig.js";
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
 */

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

const disableSchema = z.object({
  password: z.string().min(1, "Mot de passe requis"),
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
 */
const PIN_INTERDITS = new Set([
  "000000", "111111", "222222", "333333", "444444", "555555", "666666", "777777",
  "888888", "999999", "012345", "123456", "234567", "345678", "456789", "567890",
  "654321", "543210", "987654", "876543", "765432", "098765", "121212", "123123",
  "112233", "123321", "101010", "010101", "111222", "222111", "696969", "159753",
  "147258", "258369", "135790", "142536", "159357", "666999", "123654", "112358",
]);

/** Suite strictement croissante ou décroissante (123456, 3456789, 9876543…). */
function estUneSuite(pin: string): boolean {
  let croissante = true;
  let decroissante = true;
  for (let i = 1; i < pin.length; i += 1) {
    const precedent = Number(pin[i - 1]);
    const actuel = Number(pin[i]);
    if (actuel !== precedent + 1) croissante = false;
    if (actuel !== precedent - 1) decroissante = false;
  }
  return croissante || decroissante;
}

/** Un seul chiffre répété (000000, 4444444…). */
function estRepetitif(pin: string): boolean {
  return /^(\d)\1*$/.test(pin);
}

/** Motif de 2 ou 3 chiffres répété en boucle (121212, 123123, 112211…). */
function estUnMotifRepete(pin: string): boolean {
  for (const taille of [1, 2, 3]) {
    if (pin.length % taille !== 0 || pin.length / taille < 2) continue;
    const motif = pin.slice(0, taille);
    if (pin === motif.repeat(pin.length / taille)) return true;
  }
  return false;
}

function pinTropDevinable(pin: string): boolean {
  return PIN_INTERDITS.has(pin) || estRepetitif(pin) || estUneSuite(pin) || estUnMotifRepete(pin);
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

/** Sélection commune : jamais passwordHash au-delà de ce qui est strictement utile. */
const CHAMPS = {
  id: true,
  email: true,
  passwordHash: true,
  totpSecretEncrypted: true,
  totpEnabledAt: true,
  totpBackupCodesHashed: true,
  pinHash: true,
  pinUpdatedAt: true,
} as const;

async function chargerTitulaire(request: FastifyRequest) {
  return prisma.user.findUnique({ where: { id: request.auth!.sub }, select: CHAMPS });
}

export async function securityRoutes(app: FastifyInstance) {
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
        // Un enrôlement commencé puis abandonné : le front peut proposer de reprendre.
        enrolementEnCours: user.totpEnabledAt === null && user.totpSecretEncrypted !== null,
      },
      pin: {
        defini: user.pinHash !== null,
        misAJourLe: user.pinUpdatedAt,
      },
      codesDeSecours: {
        restants:
          user.totpEnabledAt === null
            ? 0
            : compterCodesSecoursRestants(user.totpBackupCodesHashed),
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
    const setting = await getSiteSetting();
    const issuer = `${setting.brandPrefix}${setting.brandSuffix}`;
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

    const codes = genererCodesSecours();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpEnabledAt: new Date(),
        totpBackupCodesHashed: serialiserCodesSecours(codes.stockes),
      },
    });
    effacerEssais(user.id, "totp-enable");

    await notify(
      user.id,
      "SECURITY",
      "Double authentification activée",
      "Votre espace client demande désormais un code à usage unique à chaque connexion. " +
        "Si vous n'êtes pas à l'origine de cette activation, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_ENABLED");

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
   * Désactivation : mot de passe ET code valide. Les deux, jamais l'un sans l'autre —
   * un jeton volé ne doit pas suffire à retirer le second facteur, et le seul mot
   * de passe non plus (sinon le second facteur ne serait qu'un décor).
   *
   * Un code de SECOURS est accepté ici, et consommé : un client qui a perdu son
   * téléphone doit pouvoir reprendre la main, sinon il reste enfermé dehors.
   */
  app.post("/api/client/security/totp/disable", async (request, reply) => {
    const parsed = disableSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await chargerTitulaire(request);
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    if (user.totpEnabledAt === null) {
      return reply.code(409).send({ error: "La double authentification n'est pas active." });
    }

    if (!consommerEssai(user.id, "totp-disable", 5)) {
      return reply
        .code(429)
        .send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
    }

    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      await journaliser(app, user.id, "CLIENT_2FA_DISABLE_FAILED", { motif: "mot de passe" });
      return reply.code(400).send({ error: "Mot de passe incorrect" });
    }

    const secret = decryptSecret(user.totpSecretEncrypted);
    const codeTotpValide = secret ? await verifierCodeTotp(secret, parsed.data.code) : false;
    // Pas besoin d'écrire le résultat de la consommation : la mise à jour qui
    // suit efface DE TOUTE FAÇON tous les codes de secours. On ne s'en sert ici
    // que pour savoir si le code présenté en était un.
    const codeDeSecoursValide =
      !codeTotpValide && consommerCodeSecours(user.totpBackupCodesHashed, parsed.data.code) !== null;

    if (!codeTotpValide && !codeDeSecoursValide) {
      await journaliser(app, user.id, "CLIENT_2FA_DISABLE_FAILED", { motif: "code" });
      return reply
        .code(400)
        .send({ error: "Code incorrect. Saisissez le code de votre application, ou un code de secours." });
    }

    // Tout est effacé d'un coup : secret, activation et codes de secours. Le
    // compte redevient un compte sans second facteur, et un futur enrôlement
    // repartira d'un secret neuf — jamais de celui-ci.
    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEncrypted: null,
        totpEnabledAt: null,
        totpBackupCodesHashed: null,
      },
    });
    effacerEssais(user.id, "totp-disable");

    await notify(
      user.id,
      "SECURITY",
      "Double authentification désactivée",
      "Votre espace client ne demande plus de code à usage unique à la connexion. " +
        "Si vous n'êtes pas à l'origine de cette désactivation, changez votre mot de passe sans " +
        "attendre et contactez votre conseiller.",
      "/app/profile.html"
    );
    await journaliser(app, user.id, "CLIENT_2FA_DISABLED", {
      avecCodeDeSecours: !codeTotpValide,
    });

    return reply.send({ ok: true, message: "Double authentification désactivée." });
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
