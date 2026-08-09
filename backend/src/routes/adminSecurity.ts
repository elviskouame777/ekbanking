import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram, nomAdmin } from "../lib/telegram.js";
import { NOMBRE_CODES_SECOURS, compterCodesSecoursRestants } from "../lib/totp.js";

/**
 * PROCÉDURE DE SECOURS DU SECOND FACTEUR — côté back-office.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CETTE ROUTE EXISTE
 *
 * La double authentification est obligatoire : sans elle, personne n'entre. Un
 * client qui perd son téléphone ET ses huit codes de secours n'a donc plus AUCUN
 * chemin vers son argent — il ne peut même pas se connecter pour demander de
 * l'aide, puisque se connecter est précisément ce qu'il n'arrive plus à faire.
 * Sans procédure de secours, la seule issue serait un UPDATE SQL en production
 * sur la base de la banque : sans trace, sans motif, sans notification.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE LE RÉARMEMENT FAIT, ET CE QU'IL NE FAIT PAS
 *
 * Il efface le secret, la date d'activation et les codes de secours, et
 * INCRÉMENTE tokenVersion. Ce dernier point n'est pas cosmétique : si quelqu'un
 * détient une session ouverte sur ce compte — l'hypothèse même qui motive
 * souvent l'appel du client —, retirer le second facteur sans chasser les
 * sessions lui laisserait sa place au chaud. Toutes tombent, y compris celle du
 * titulaire, qui devra se reconnecter.
 *
 * Il ne touche NI au mot de passe, NI au code PIN, NI aux comptes. Et il ne rend
 * pas le compte accessible « au seul mot de passe » : à sa prochaine connexion,
 * le client repassera par l'ENRÔLEMENT FORCÉ (routes/security.ts) et reposera un
 * second facteur avant d'obtenir la moindre session.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LE MOTIF EST OBLIGATOIRE
 *
 * Réinitialiser le second facteur de quelqu'un est l'action la PLUS SENSIBLE du
 * back-office : c'est, littéralement, la marche à suivre d'une prise de contrôle
 * réussie — obtenir le mot de passe, puis appeler la banque en se faisant passer
 * pour le titulaire. Elle doit donc laisser derrière elle une trace MOTIVÉE,
 * relisible des mois plus tard : qui a réarmé, quand, et sur quelle
 * justification. D'où la raison écrite exigée par zod, journalisée (logAdminAction),
 * doublée d'une notification au client et d'une alerte Telegram immédiate.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠️ CHEMIN DES ROUTES
 *
 * Elles vivent sous /api/admin/users/:id/security/2fa — et non sous
 * /api/admin/users/:id/2fa — parce que routes/admin.ts déclarait, à l'origine,
 * un POST /api/admin/users/:id/2fa/reset antérieur et plus faible : ni motif,
 * ni chasse des sessions, et un message devenu FAUX (« le compte se reconnecte
 * avec le seul mot de passe »). Deux déclarations du même couple méthode +
 * chemin font échouer Fastify au démarrage, d'où le chemin distinct.
 *
 * Cette ancienne route a depuis été SUPPRIMÉE de routes/admin.ts : le chemin
 * /api/admin/users/:id/2fa/reset répond désormais 404, et les routes ci-dessous
 * sont les seules à réarmer un second facteur. Le chemin en « /security/ » est
 * conservé tel quel : c'est celui qu'appelle admin-panel/client.html, et c'est
 * lui que visent les règles de lib/authRateLimit.ts.
 */

const resetSchema = z.object({
  /**
   * Motif écrit. `min(3)` plutôt que `min(1)` : une raison d'un seul caractère
   * n'est pas une raison, et c'est cette ligne qu'un contrôle relira dans un an.
   */
  reason: z
    .string()
    .trim()
    .min(3, "Indiquez le motif de la réinitialisation (obligatoire)")
    .max(500, "Motif trop long (500 caractères maximum)"),
});

const CHAMPS = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  totpEnabledAt: true,
  totpSecretEncrypted: true,
  totpBackupCodesHashed: true,
  pinHash: true,
  /** Booléen déduit côté serveur ; l'empreinte elle-même ne sort jamais d'ici. */
  loginCodeHash: true,
  loginCodeUpdatedAt: true,
} as const;

export async function adminSecurityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /**
   * État du second facteur d'un client, pour la fiche du back-office.
   *
   * Volontairement pauvre : des booléens, une date, un compteur. Jamais le
   * secret (même chiffré), jamais les empreintes des codes de secours — le
   * panneau d'administration n'a aucun besoin de les voir, et les envoyer
   * reviendrait à les déposer dans le cache du navigateur du conseiller.
   */
  app.get("/api/admin/users/:id/security/2fa", async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    const active = user.totpEnabledAt !== null;
    return reply.send({
      active,
      activeeLe: user.totpEnabledAt,
      /** Secret posé mais jamais confirmé : le client s'est arrêté en chemin. */
      enrolementEnCours: !active && user.totpSecretEncrypted !== null,
      /** Obligatoire pour tous : un compte « non activé » est un compte à ré-enrôler. */
      obligatoire: true,
      codesDeSecours: {
        restants: active ? compterCodesSecoursRestants(user.totpBackupCodesHashed) : 0,
        total: NOMBRE_CODES_SECOURS,
      },
      pinDefini: user.pinHash !== null,
      /**
       * Code de connexion à six chiffres. Un booléen et une date, jamais
       * l'empreinte : le conseiller a besoin de savoir si le client peut encore
       * entrer, pas de quoi éprouver son code hors ligne.
       */
      codeDeConnexion: {
        defini: user.loginCodeHash !== null,
        misAJourLe: user.loginCodeUpdatedAt,
      },
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     REMISE À ZÉRO DU CODE DE CONNEXION — le filet du client qui l'a oublié

     Dès qu'un client a posé son code, le mot de passe cesse d'être une porte de
     connexion (routes/auth.ts). Un code oublié laisserait donc le titulaire
     entièrement dehors : il ne peut pas se connecter pour en changer, et aucun
     SMTP n'est branché sur cette banque pour le lui réinitialiser. Sans cette
     route, la seule issue serait un UPDATE SQL en production — sans trace, sans
     motif, sans notification.

     CE QU'ELLE FAIT : elle efface le code et INCRÉMENTE tokenVersion. Le client
     repasse alors par son MOT DE PASSE (redevenu la porte, puisque
     `loginCodeHash` est de nouveau null), puis rechoisit un code à l'écran
     prévu. Elle ne touche NI au mot de passe, NI au second facteur, NI au PIN,
     NI aux comptes — et elle ne rend le compte joignable qu'au mot de passe ET
     au second facteur, qui reste obligatoire.

     LE MOTIF EST OBLIGATOIRE, pour la même raison que la réinitialisation du
     second facteur : retirer un moyen d'authentification à quelqu'un est
     littéralement la marche à suivre d'une prise de contrôle réussie. La trace
     doit être relisible des mois plus tard.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/login-code/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.loginCodeHash === null) {
      // Rien à effacer : ce client se connecte déjà avec son mot de passe. On
      // refuse plutôt que d'incrémenter tokenVersion pour rien — cela
      // déconnecterait le titulaire sans lui rendre le moindre service.
      return reply.code(409).send({
        error:
          "Ce client n'a pas de code de connexion : il se connecte déjà avec son mot de passe. " +
          "Il n'y a rien à réinitialiser.",
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        loginCodeHash: null,
        loginCodeUpdatedAt: null,
        // Chasse toutes les sessions ouvertes, y compris celle d'un éventuel
        // intrus : c'est souvent l'hypothèse même qui motive l'appel du client.
        tokenVersion: { increment: 1 },
      },
    });

    await logAdminAction(request.auth!.sub, "CLIENT_LOGIN_CODE_RESET", "User", user.id, {
      motif: reason,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Code de connexion réinitialisé",
      "Un conseiller vient de réinitialiser votre code de connexion à 6 chiffres. Toutes vos " +
        "sessions ouvertes ont été fermées. Reconnectez-vous avec votre MOT DE PASSE : il " +
        "redevient votre moyen d'entrée, et l'application vous proposera aussitôt de choisir un " +
        "nouveau code. Si vous n'êtes pas à l'origine de cette demande, contactez immédiatement " +
        "votre conseiller.",
      "/app/profile.html"
    );

    notifierTelegram("securite", "Code de connexion réinitialisé", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Le client se reconnecte avec son mot de passe, puis choisit un nouveau code à 6 chiffres. " +
        "Le second facteur, lui, n'a pas été touché.",
    ]);

    return reply.send({
      ok: true,
      message:
        "Code de connexion réinitialisé et sessions fermées. Le client se reconnecte avec son " +
        "mot de passe, puis choisit un nouveau code à 6 chiffres.",
    });
  });

  /**
   * Réarmement. Le client repassera par l'enrôlement forcé à sa prochaine
   * connexion : il n'y a jamais, à aucun instant, de compte joignable au seul
   * mot de passe.
   */
  app.post("/api/admin/users/:id/security/2fa/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.totpEnabledAt === null && user.totpSecretEncrypted === null) {
      // Rien à réarmer : ce compte n'a ni application enrôlée, ni enrôlement en
      // cours. On refuse plutôt que d'incrémenter tokenVersion pour rien — cela
      // déconnecterait le titulaire sans lui rendre le moindre service.
      return reply.code(409).send({
        error:
          "Ce compte n'a ni application d'authentification enrôlée, ni enrôlement en cours. " +
          "Il n'y a rien à réinitialiser : le client posera son second facteur lui-même à sa " +
          "prochaine connexion.",
      });
    }

    const avaitDeuxFacteurs = user.totpEnabledAt !== null;

    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEncrypted: null,
        totpEnabledAt: null,
        totpBackupCodesHashed: null,
        // Chasse TOUTES les sessions ouvertes sur ce compte, y compris celle
        // d'un éventuel intrus : c'est la moitié utile de l'opération.
        tokenVersion: { increment: 1 },
      },
    });

    await logAdminAction(request.auth!.sub, "CLIENT_2FA_RESET", "User", user.id, {
      motif: reason,
      avaitDeuxFacteurs,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Double authentification réinitialisée",
      "Un conseiller vient de réinitialiser la double authentification de votre compte. Toutes " +
        "vos sessions ouvertes ont été fermées. À votre prochaine connexion, vous serez invité " +
        "à enrôler de nouveau une application d'authentification et à noter de nouveaux codes " +
        "de secours — c'est obligatoire pour accéder à votre espace. Si vous n'êtes pas à " +
        "l'origine de cette demande, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );

    notifierTelegram("securite", "Double authentification réinitialisée", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Toutes les sessions du compte ont été fermées. Le client devra ré-enrôler une " +
        "application d'authentification à sa prochaine connexion.",
    ]);

    return reply.send({
      ok: true,
      message:
        "Double authentification réinitialisée et sessions fermées. À sa prochaine connexion, le " +
        "client enrôlera une nouvelle application d'authentification avant d'accéder à son espace.",
    });
  });
}
