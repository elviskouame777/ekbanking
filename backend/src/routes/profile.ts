import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import {
  requireClient,
  hashPassword,
  verifyPassword,
  signToken,
  setAuthCookies,
} from "../lib/auth.js";
import { notify } from "../lib/notifications.js";
import { formatIban } from "../lib/iban.js";
import { formatCustomerNumber } from "../lib/identifiers.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { emettreEtEnvoyerVerification } from "./verify.js";
import { smtpEstConfigure, alerterSecuriteParEmail } from "../lib/mailer.js";

/**
 * Profil du client : ce qu'il voit de lui-même, et le peu qu'il peut changer seul.
 *
 * Règle cardinale : le titulaire est TOUJOURS request.auth.sub. Aucune de ces routes
 * n'accepte d'identifiant d'utilisateur dans l'URL ou le corps — sinon un client
 * pourrait changer le mot de passe d'un autre en devinant son id.
 *
 * L'ADRESSE POSTALE n'est volontairement PAS modifiable ici : c'est une donnée
 * d'identification bancaire, elle passe par un conseiller. Aucune route ne l'expose
 * en écriture — le front explique la démarche avec les coordonnées de la banque,
 * renvoyées par GET /api/client/profile.
 */

const passwordSchema = z.object({
  // On n'impose PAS de longueur minimale à l'actuel : un ancien mot de passe plus
  // court doit pouvoir servir à en poser un nouveau, conforme.
  currentPassword: z.string().min(1, "Mot de passe actuel requis"),
  newPassword: z.string().min(8, "Le nouveau mot de passe doit faire au moins 8 caractères"),
});

const emailSchema = z.object({
  currentPassword: z.string().min(1, "Mot de passe actuel requis"),
  // Canonique dès l'entrée : même règle qu'à l'inscription (routes/auth.ts).
  newEmail: z.string().trim().toLowerCase().email("Adresse email invalide"),
});

const phoneSchema = z.object({
  // Chaîne vide = le client efface son numéro. Format volontairement permissif
  // (indicatifs internationaux, espaces, points), la banque vérifie à l'usage.
  phone: z
    .string()
    .trim()
    .max(30, "Numéro trop long")
    .regex(/^[0-9+().\s-]*$/, "Numéro de téléphone invalide")
    .nullable()
    .optional(),
});

/**
 * Journal d'une action faite par le CLIENT lui-même.
 * logAdminAction() est réservé aux administrateurs (actorId pointe sur AdminUser) :
 * ici l'acteur est le système agissant pour le titulaire, d'où actorType SYSTEM.
 * Ne fait jamais échouer l'opération : le changement est déjà acquis en base.
 */
async function logClientAction(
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

/* ═══════════════════════════════════════════════════════════════════════════
   TRACE DES ÉCHECS DE VÉRIFICATION DU MOT DE PASSE ACTUEL

   Ces deux routes (mot de passe, email) exigent le mot de passe en cours : ce
   sont les seuls endroits où, JETON EN MAIN, on peut encore éprouver le secret
   du titulaire. Un intrus ayant volé un jeton y essaie donc ses hypothèses —
   et jusqu'ici seuls les SUCCÈS laissaient une trace : l'attaque était
   parfaitement invisible, dans le journal comme pour le client.

   Le compteur d'échecs « consécutifs » se lit dans le journal lui-même plutôt
   que dans une colonne dédiée : pas de migration, et l'historique reste
   consultable. Consécutif = depuis la dernière vérification réussie, et au plus
   sur 24 h — cinq échecs étalés sur un an ne sont pas une attaque.
   ═══════════════════════════════════════════════════════════════════════════ */

const ACTION_ECHEC = "CLIENT_PASSWORD_VERIFY_FAILED";
/** Toute action qui prouve que le titulaire connaissait son mot de passe. */
const ACTIONS_SUCCES = [
  "CLIENT_PASSWORD_VERIFY_OK",
  "CLIENT_PASSWORD_CHANGED",
  "CLIENT_EMAIL_CHANGED",
];
const SEUIL_ALERTE = 5;
const FENETRE_ALERTE_MS = 24 * 60 * 60 * 1000;

/** Marque une vérification réussie : c'est elle qui remet la série d'échecs à zéro. */
async function tracerVerificationReussie(app: FastifyInstance, userId: string, contexte: string) {
  await logClientAction(app, userId, "CLIENT_PASSWORD_VERIFY_OK", { contexte });
}

/**
 * Journalise un échec et, au 5e consécutif (puis tous les 5), prévient le client.
 * Entièrement défensive : la réponse HTTP de la route ne dépend jamais d'elle.
 */
async function tracerEchecMotDePasse(app: FastifyInstance, userId: string, contexte: string) {
  await logClientAction(app, userId, ACTION_ECHEC, { contexte });

  try {
    const depuis = new Date(Date.now() - FENETRE_ALERTE_MS);
    const dernierSucces = await prisma.auditLog.findFirst({
      where: {
        entityType: "User",
        entityId: userId,
        action: { in: ACTIONS_SUCCES },
        createdAt: { gte: depuis },
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });

    // Point de départ de la série : la dernière réussite, ou 24 h en arrière.
    const debutSerie =
      dernierSucces && dernierSucces.createdAt > depuis ? dernierSucces.createdAt : depuis;

    const echecs = await prisma.auditLog.count({
      where: {
        entityType: "User",
        entityId: userId,
        action: ACTION_ECHEC,
        createdAt: { gt: debutSerie },
      },
    });

    // Au 5e, au 10e, au 15e… : on alerte sans inonder la boîte du client.
    if (echecs >= SEUIL_ALERTE && echecs % SEUIL_ALERTE === 0) {
      await notify(
        userId,
        "SECURITY",
        "Tentatives répétées sur votre mot de passe",
        `${echecs} tentatives de vérification de votre mot de passe ont échoué depuis votre espace client. ` +
          "Si vous n'êtes pas à l'origine de ces essais, changez votre mot de passe sans attendre — " +
          "cela déconnectera toutes les autres sessions — puis contactez votre conseiller.",
        "/app/profile.html"
      );
    }
  } catch (err) {
    // L'échec est déjà journalisé : l'alerte est un bonus, jamais un point de rupture.
    app.log.error({ err, userId }, "Comptage des échecs de mot de passe impossible");
  }
}

export async function profileRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * Identité du titulaire + ses comptes (avec IBAN, pour l'attestation).
   * JAMAIS passwordHash. Les coordonnées de la banque accompagnent la réponse :
   * le front s'en sert pour le bloc « changement d'adresse : contactez votre conseiller ».
   */
  app.get("/api/client/profile", async (request, reply) => {
    const [user, accounts, setting] = await Promise.all([
      prisma.user.findUnique({
        where: { id: request.auth!.sub },
        select: {
          id: true,
          // Identifiant de connexion : il doit rester consultable dans l'espace
          // client, sinon le seul endroit où le titulaire l'a vu est l'écran
          // d'inscription — et il ne le reverra jamais.
          customerNumber: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          status: true,
          createdAt: true,
        },
      }),
      prisma.account.findMany({
        where: { userId: request.auth!.sub },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          accountNumber: true,
          iban: true,
          type: true,
          currency: true,
          status: true,
          createdAt: true,
        },
      }),
      getSiteSetting(),
    ]);

    // requireClient a déjà relu l'utilisateur : ce cas ne survient qu'en cas de
    // suppression entre les deux lectures. On refuse plutôt que de renvoyer null.
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    return {
      ...user,
      // Forme lisible « 68 35 65 10 15 », pour l'affichage et la dictée au
      // téléphone. Le champ brut reste présent : c'est lui qu'on recopie.
      customerNumberFormate: formatCustomerNumber(user.customerNumber),
      // Date d'ouverture de la relation bancaire, sous un nom explicite pour le front.
      ouvertLe: user.createdAt,
      comptes: accounts.map((account) => ({
        ...account,
        ibanFormate: account.iban ? formatIban(account.iban) : null,
      })),
      banque: {
        nom: `${setting.brandPrefix}${setting.brandSuffix}`,
        contactEmail: setting.contactEmail,
        contactPhone: setting.contactPhone,
        contactAddress: setting.contactAddress,
      },
      // Repère explicite pour le front : l'adresse postale n'a pas de route d'écriture.
      adresseModifiableEnLigne: false,
    };
  });

  /** Changement de mot de passe : l'actuel est exigé, le nouveau doit être différent. */
  app.put("/api/client/profile/password", async (request, reply) => {
    const parsed = passwordSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { currentPassword, newPassword } = parsed.data;

    const user = await prisma.user.findUnique({ where: { id: request.auth!.sub } });
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      await tracerEchecMotDePasse(app, user.id, "changement de mot de passe");
      return reply.code(400).send({ error: "Mot de passe actuel incorrect" });
    }
    await tracerVerificationReussie(app, user.id, "changement de mot de passe");
    if (await verifyPassword(newPassword, user.passwordHash)) {
      return reply
        .code(400)
        .send({ error: "Le nouveau mot de passe doit être différent de l'actuel" });
    }

    // Le compteur de session est incrémenté DANS LA MÊME écriture que le nouveau
    // mot de passe : à la seconde où le hash change, tous les jetons émis avant
    // deviennent invalides — y compris ceux d'un éventuel intrus.
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(newPassword),
        tokenVersion: { increment: 1 },
        /**
         * Le titulaire reprend la main : le drapeau « réinitialisation
         * administrative en cours » s'éteint ICI, et nulle part ailleurs.
         *
         * Cette colonne ne date pas les changements de mot de passe — elle
         * répond à « un conseiller vient-il d'en dicter un, que le titulaire
         * n'a pas encore remplacé ? » (voir prisma/schema.prisma). La laisser
         * en place après ce changement ferait afficher indéfiniment, sur la
         * fiche du back-office, un mot de passe provisoire qui n'existe plus.
         * Écrit dans la MÊME transaction que le nouveau hachage : les deux
         * faits sont le même fait.
         */
        passwordResetByAdminAt: null,
      },
      select: { id: true, tokenVersion: true },
    });

    // …ce qui vaut AUSSI pour le jeton du client qui vient de faire le changement :
    // on lui en rend un frais, sinon sa propre page se déconnecterait aussitôt.
    const token = signToken({ sub: user.id, role: "CLIENT", tv: updated.tokenVersion });
    // Le cookie en place porte l'ancien tokenVersion : on le remplace.
    setAuthCookies(reply, token);

    await notify(
      user.id,
      "SECURITY",
      "Mot de passe modifié",
      "Le mot de passe de votre espace client vient d'être modifié. Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await logClientAction(app, user.id, "CLIENT_PASSWORD_CHANGED");

    // Alerte par e-mail, NON attendue : le mot de passe est déjà changé, un
    // courrier qui ne part pas ne doit ni annuler ni retarder la réponse.
    // Elle part à l'ADRESSE ENREGISTRÉE, la seule que le titulaire contrôle.
    alerterSecuriteParEmail(user.email, user.firstName, "Changement du mot de passe", {
      appareil: request.headers["user-agent"],
      adresseIp: request.ip,
    });

    return reply.send({
      ok: true,
      token,
      message: "Mot de passe modifié. Vos autres sessions ont été déconnectées.",
    });
  });

  /** Changement d'email : mot de passe actuel exigé, unicité garantie (409 sinon). */
  app.put("/api/client/profile/email", async (request, reply) => {
    const parsed = emailSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { currentPassword, newEmail } = parsed.data;

    const user = await prisma.user.findUnique({ where: { id: request.auth!.sub } });
    if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });

    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      await tracerEchecMotDePasse(app, user.id, "changement d'adresse email");
      return reply.code(400).send({ error: "Mot de passe actuel incorrect" });
    }
    await tracerVerificationReussie(app, user.id, "changement d'adresse email");
    if (newEmail === user.email.trim().toLowerCase()) {
      return reply.code(400).send({ error: "Cette adresse est déjà la vôtre" });
    }

    // Unicité vérifiée SANS tenir compte de la casse, et en s'excluant soi-même.
    // Une recherche exacte laissait passer « Marie.Dupont@… » face à
    // « marie.dupont@… » : deux titulaires se retrouvaient alors sur la même
    // boîte mail réelle. La base porte le même filet (index unique sur lower(email)).
    const existing = await prisma.user.findFirst({
      where: { email: { equals: newEmail, mode: "insensitive" }, NOT: { id: user.id } },
      select: { id: true },
    });
    if (existing) return reply.code(409).send({ error: "Cet email est déjà utilisé" });

    const previousEmail = user.email;
    try {
      /**
       * La preuve de possession ne se transporte PAS d'une boîte à l'autre.
       *
       * En n'écrivant que `email`, on transférait le `emailVerifiedAt` acquis sur
       * l'ANCIENNE adresse à la nouvelle, qui n'a jamais rien prouvé : le
       * back-office affichait « email vérifié » pour une adresse quelconque, et
       * tout le courrier de la banque y partait. Le dossier repasse donc en « non
       * vérifié » DANS LA MÊME écriture que le changement, et l'ancien jeton est
       * effacé (il visait l'ancienne adresse).
       */
      await prisma.user.update({
        where: { id: user.id },
        data: {
          email: newEmail,
          emailVerifiedAt: null,
          verificationTokenHash: null,
          verificationSentAt: null,
          verificationExpiresAt: null,
        },
      });
    } catch (err) {
      // Course entre la vérification et l'écriture : la contrainte unique tranche.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return reply.code(409).send({ error: "Cet email est déjà utilisé" });
      }
      throw err;
    }

    // Notification déposée APRÈS l'écriture : elle porte donc sur le compte dont
    // l'email en base est déjà le nouveau.
    await notify(
      user.id,
      "SECURITY",
      "Adresse email modifiée",
      `L'adresse email de votre espace client est désormais ${newEmail}. Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement votre conseiller.`,
      "/app/profile.html"
    );
    await logClientAction(app, user.id, "CLIENT_EMAIL_CHANGED", {
      from: previousEmail,
      to: newEmail,
    });

    // Nouveau lien de confirmation vers la NOUVELLE boîte. Ne lève jamais : un
    // courrier qui ne part pas n'annule pas le changement d'adresse (le filet
    // reste le lien que l'administrateur transmet depuis le back-office).
    await emettreEtEnvoyerVerification({ id: user.id, email: newEmail, firstName: user.firstName });

    return reply.send({
      ok: true,
      email: newEmail,
      message: smtpEstConfigure()
        ? "Adresse email modifiée. Un lien de confirmation vient d'être envoyé à cette nouvelle adresse : ouvrez-le pour la confirmer."
        : "Adresse email modifiée. Elle reste à confirmer : votre conseiller vous transmettra le lien de confirmation.",
    });
  });

  /** Téléphone : seule coordonnée que le client tient à jour lui-même. */
  app.put("/api/client/profile/phone", async (request, reply) => {
    const parsed = phoneSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const raw = parsed.data.phone ?? "";
    const phone = raw.length > 0 ? raw : null;

    const user = await prisma.user.update({
      where: { id: request.auth!.sub },
      data: { phone },
      select: { id: true, phone: true },
    });

    await notify(
      user.id,
      "PROFILE_UPDATED",
      "Numéro de téléphone mis à jour",
      phone
        ? `Votre numéro de téléphone est désormais ${phone}.`
        : "Votre numéro de téléphone a été retiré de votre dossier.",
      "/app/profile.html"
    );
    await logClientAction(app, user.id, "CLIENT_PHONE_CHANGED");

    return reply.send({ ok: true, phone: user.phone, message: "Numéro de téléphone mis à jour." });
  });
}
