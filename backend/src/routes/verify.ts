import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notifierVerificationParEmail, lienVerification, smtpEstConfigure } from "../lib/mailer.js";

/**
 * VÉRIFICATION DE L'ADRESSE EMAIL
 * ─────────────────────────────────────────────────────────────────────────────
 * Jusqu'ici, n'importe qui pouvait ouvrir un dossier avec l'adresse d'un tiers.
 * Le demandeur doit désormais prouver qu'il possède la boîte déclarée.
 *
 * Le jeton n'est jamais stocké en clair : seule son empreinte SHA-256 est
 * conservée. SHA-256 suffit ici — 32 octets aléatoires ne se devinent pas, il
 * n'y a donc rien à ralentir comme pour un mot de passe.
 *
 * ⚠️ Ce module ne bloque RIEN. Une adresse non vérifiée n'empêche ni
 * l'inscription, ni l'examen du dossier par l'administrateur : la banque valide
 * à la main de toute façon, et aucun serveur SMTP n'est encore branché.
 * L'information est portée à la connaissance de l'administrateur, qui tranche.
 */

/** Durée de validité d'un lien de vérification. */
export const DUREE_VALIDITE_MS = 24 * 60 * 60 * 1000;

/** Délai minimal entre deux envois pour un même compte (anti-pilonnage de boîte). */
export const DELAI_RENVOI_MS = 2 * 60 * 1000;

export function empreinteJeton(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Fabrique un jeton neuf et l'inscrit sur le dossier.
 * Renvoie le jeton EN CLAIR : il ne doit sortir que par e-mail, ou par la route
 * admin prévue pour le transmettre à la main. Jamais dans une réponse publique.
 */
export async function creerJetonVerification(
  userId: string
): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + DUREE_VALIDITE_MS);
  await prisma.user.update({
    where: { id: userId },
    data: {
      verificationTokenHash: empreinteJeton(token),
      verificationSentAt: new Date(),
      verificationExpiresAt: expiresAt,
    },
  });
  return { token, expiresAt };
}

/**
 * Émet un jeton et DÉCLENCHE l'envoi, sans l'attendre.
 *
 * ⚠️ Les deux moitiés n'ont pas le même statut, et c'est tout l'objet de cette
 * fonction : l'émission du jeton est une écriture en base, elle doit réussir et
 * elle est donc attendue ; l'envoi, lui, dépend d'un tiers (le serveur SMTP) et
 * ne doit RIEN retenir. Attendre l'envoi mettait la requête HTTP à la merci du
 * serveur d'envoi — une inscription passait de 0,6 s à 8 s sur un hôte mal
 * orthographié, et la route publique de renvoi devenait un oracle : réponse
 * instantanée pour une adresse inconnue, plusieurs secondes pour un client de
 * la banque, de quoi énumérer la clientèle sans même avoir de compte.
 *
 * Ne lève jamais : un e-mail qui ne part pas ne doit annuler ni l'inscription ni
 * le renvoi (le filet est côté admin, via /verification-link).
 */
export async function emettreEtEnvoyerVerification(user: {
  id: string;
  email: string;
  firstName: string;
}): Promise<{ emis: boolean }> {
  try {
    const { token } = await creerJetonVerification(user.id);
    // Aucun await : la fonction rend la main dès le jeton écrit.
    notifierVerificationParEmail(user.email, user.firstName, token);
    return { emis: true };
  } catch (err) {
    console.warn(
      `[verify] Émission du jeton de vérification impossible pour ${user.id} — ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
    return { emis: false };
  }
}

/** 64 caractères hexadécimaux : la forme exacte de crypto.randomBytes(32).toString("hex"). */
const tokenSchema = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/, "Jeton invalide") });

const resendSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
});

/**
 * Réponse UNIQUE du renvoi : elle ne dépend ni de l'existence du compte, ni de
 * son état, ni du succès d'un envoi PARTICULIER — sinon cette route deviendrait
 * un moyen commode de savoir qui est client de la banque.
 *
 * Elle dépend en revanche de la présence d'un serveur d'envoi, qui est un fait
 * GLOBAL, identique pour tous les visiteurs : annoncer un courrier alors
 * qu'aucun SMTP n'est branché laisserait le demandeur attendre indéfiniment un
 * message qui ne partira pas, et le renvoyer vers la même impasse à chaque essai.
 */
function reponseRenvoi() {
  return {
    message: smtpEstConfigure()
      ? "Si un compte est associé à cette adresse et qu'elle n'est pas encore confirmée, " +
        "un nouvel email vient d'être envoyé. Pensez à regarder vos courriers indésirables."
      : "Votre demande est enregistrée. La confirmation de votre adresse ne se fait pas encore " +
        "par email : contactez votre conseiller, qui vous transmettra le lien.",
  };
}

export async function verifyRoutes(app: FastifyInstance) {
  // ── Confirmation par le lien reçu ───────────────────────────────────────
  app.get("/api/auth/verify", async (request, reply) => {
    const parsed = tokenSchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        statut: "invalide",
        error: "Lien de vérification invalide : le jeton est absent ou mal formé.",
      });
    }

    const user = await prisma.user.findUnique({
      where: { verificationTokenHash: empreinteJeton(parsed.data.token) },
      select: { id: true, firstName: true, emailVerifiedAt: true, verificationExpiresAt: true },
    });

    if (!user) {
      return reply.code(404).send({
        statut: "inconnu",
        error:
          "Ce lien de vérification est inconnu. Il a peut-être été remplacé par un lien plus récent : " +
          "utilisez le dernier email reçu, ou demandez-en un nouveau.",
      });
    }

    // Testé AVANT l'expiration : un lien déjà utilisé doit dire « déjà vérifié »,
    // pas « expiré », même si ses 24 h sont écoulées depuis.
    if (user.emailVerifiedAt) {
      return reply.send({
        statut: "deja_verifie",
        message: "Cette adresse email est déjà confirmée. Vous n'avez rien d'autre à faire.",
        verifiedAt: user.emailVerifiedAt,
      });
    }

    if (!user.verificationExpiresAt || user.verificationExpiresAt.getTime() < Date.now()) {
      return reply.code(410).send({
        statut: "expire",
        error:
          "Ce lien de vérification a expiré (il est valable 24 heures). Demandez-en un nouveau.",
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerifiedAt: new Date(),
        // Le jeton devient inopérant : emailVerifiedAt est testé en premier.
        // On conserve l'empreinte pour pouvoir répondre « déjà confirmée » à
        // quelqu'un qui reclique son lien, au lieu du déroutant « inconnu ».
        verificationExpiresAt: null,
      },
    });

    return reply.send({
      statut: "verifie",
      message:
        "Votre adresse email est confirmée. Votre demande d'ouverture de compte va être " +
        "examinée par un conseiller ; vous serez prévenu de la décision.",
    });
  });

  // ── Renvoi d'un email de confirmation ──────────────────────────────────
  app.post("/api/auth/verify/resend", async (request, reply) => {
    const parsed = resendSchema.safeParse(request.body);
    // Même une adresse mal formée reçoit la réponse générique : répondre 400 ici
    // serait sans danger, mais autant garder une sortie unique et prévisible.
    if (!parsed.success) return reply.send(reponseRenvoi());

    const user = await prisma.user.findFirst({
      where: { email: { equals: parsed.data.email, mode: "insensitive" } },
      select: {
        id: true,
        email: true,
        firstName: true,
        emailVerifiedAt: true,
        verificationSentAt: true,
      },
    });

    if (user && !user.emailVerifiedAt) {
      const dernierEnvoi = user.verificationSentAt?.getTime() ?? 0;
      // Plafond par COMPTE : sans lui, on transforme la banque en robot
      // d'envoi contre la boîte mail d'un tiers.
      if (Date.now() - dernierEnvoi >= DELAI_RENVOI_MS) {
        await emettreEtEnvoyerVerification(user);
      } else {
        request.log.info(
          { userId: user.id },
          "Renvoi de vérification ignoré : moins de 2 minutes depuis le précédent"
        );
      }
    }

    return reply.send(reponseRenvoi());
  });

  // ── Filet de sécurité côté administration ──────────────────────────────
  /**
   * Récupère le LIEN de vérification d'un client pour le lui transmettre par un
   * autre canal (téléphone, guichet) quand l'e-mail n'est pas parti — ce qui est
   * le cas tant qu'aucun SMTP n'est configuré.
   *
   * Un jeton neuf est émis si le précédent est absent ou périmé : un lien mort
   * ne rendrait aucun service. La consultation est journalisée : c'est un
   * pouvoir réel (elle permet de confirmer l'adresse d'un client à sa place).
   */
  app.get(
    "/api/admin/users/:id/verification-link",
    { preHandler: requireAdmin },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const user = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          firstName: true,
          emailVerifiedAt: true,
          verificationExpiresAt: true,
        },
      });
      if (!user) return reply.code(404).send({ error: "Client introuvable" });

      if (user.emailVerifiedAt) {
        await logAdminAction(request.auth!.sub, "USER_VERIFICATION_LINK_VIEWED", "User", user.id, {
          resultat: "deja_verifie",
        });
        return reply.send({
          verifie: true,
          verifiedAt: user.emailVerifiedAt,
          message: "L'adresse de ce client est déjà confirmée : aucun lien n'est nécessaire.",
        });
      }

      const encoreValide =
        user.verificationExpiresAt !== null && user.verificationExpiresAt.getTime() > Date.now();

      // On ne peut PAS reconstruire un lien à partir de l'empreinte stockée
      // (c'est tout l'intérêt de ne garder qu'une empreinte) : un lien encore
      // valide mais dont le jeton en clair est perdu doit donc être renouvelé.
      const { token, expiresAt } = await creerJetonVerification(user.id);

      await logAdminAction(request.auth!.sub, "USER_VERIFICATION_LINK_VIEWED", "User", user.id, {
        resultat: "lien_emis",
        lienPrecedentEncoreValide: encoreValide,
        expireLe: expiresAt.toISOString(),
      });

      return reply.send({
        verifie: false,
        email: user.email,
        link: lienVerification(token),
        expiresAt,
        message:
          "Lien valable 24 heures. Transmettez-le au client par un canal sûr : " +
          "quiconque l'ouvre confirme l'adresse à sa place.",
      });
    }
  );
}
