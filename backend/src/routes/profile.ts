import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireClient, hashPassword, verifyPassword, signToken } from "../lib/auth.js";
import { notify } from "../lib/notifications.js";
import { formatIban } from "../lib/iban.js";
import { getSiteSetting } from "../lib/siteConfig.js";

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
      return reply.code(400).send({ error: "Mot de passe actuel incorrect" });
    }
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
      data: { passwordHash: await hashPassword(newPassword), tokenVersion: { increment: 1 } },
      select: { id: true, tokenVersion: true },
    });

    // …ce qui vaut AUSSI pour le jeton du client qui vient de faire le changement :
    // on lui en rend un frais, sinon sa propre page se déconnecterait aussitôt.
    const token = signToken({ sub: user.id, role: "CLIENT", tv: updated.tokenVersion });

    await notify(
      user.id,
      "SECURITY",
      "Mot de passe modifié",
      "Le mot de passe de votre espace client vient d'être modifié. Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );
    await logClientAction(app, user.id, "CLIENT_PASSWORD_CHANGED");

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
      return reply.code(400).send({ error: "Mot de passe actuel incorrect" });
    }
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
      await prisma.user.update({ where: { id: user.id }, data: { email: newEmail } });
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
    await logClientAction(app, user.id, "CLIENT_EMAIL_CHANGED", { from: previousEmail, to: newEmail });

    return reply.send({ ok: true, email: newEmail, message: "Adresse email modifiée." });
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
