import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import {
  requireAdmin,
  signSudoToken,
  sudoTokenTtlSecondes,
  verifyPassword,
} from "../lib/auth.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { logAdminAction } from "../lib/audit.js";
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
 * RÉGLAGES DE SÉCURITÉ DE L'ADMIN SUR SON PROPRE COMPTE.
 *
 * Volontairement séparé de adminSecurity.ts (qui gère la 2FA des CLIENTS
 * côté back-office) : ici l'admin configure SA PROPRE double
 * authentification. Pas d'identifiant d'admin dans l'URL ni dans le corps,
 * le sujet est TOUJOURS request.auth.sub — sinon un admin règlerait le
 * second facteur d'un autre.
 *
 * MODÈLE : OPT-IN, PAS DE DISPENSE
 *
 * Le pattern est calqué sur routes/security.ts côté client, avec quatre
 * différences :
 *
 *  1. Opt-in. L'admin qui n'enrôle pas la 2FA se connecte au seul mot de
 *     passe comme avant la migration. Zéro rupture pour la base existante.
 *  2. Aucune dispense. Côté client la dispense existe pour un cas humain
 *     (personne âgée perdant son téléphone, etc.) ; côté admin elle
 *     n'aurait pas de justification : un admin peut virer n'importe quel
 *     montant, sa protection ne doit pas se négocier.
 *  3. Pas de reset admin-pour-admin. Si un admin perd téléphone ET backup
 *     codes, le rétablissement passe par un SUPERADMIN direct en SQL (une
 *     route serait un contournement de la 2FA par la route elle-même).
 *  4. Pas d'email de sécurité : on n'a pas de canal mail configuré pour
 *     les admins dans ce produit. Les actions sont tracées dans
 *     AuditLog, c'est le canal qui existe.
 *
 * EN PLUS : LE MODE « SUDO »
 *
 * Quand un admin a `totpEnabledAt`, chaque action à fort impact (crédit
 * manuel, débit manuel, suspension, suppression) demande un sudo-token
 * obtenu via /api/admin/me/security/sudo : un code TOTP frais y est
 * vérifié, et un jeton court (5 min, lié à l'admin) est rendu — à poser
 * dans le header `X-Admin-Sudo` sur l'action. requireAdminSudo le vérifie.
 */

const CORPS_CODE = z.object({
  code: z
    .string()
    .trim()
    .min(1, "Code requis")
    .max(32, "Code trop long"),
});

const CORPS_DISABLE = z.object({
  motDePasse: z.string().min(1, "Mot de passe requis"),
  code: z.string().trim().min(1, "Code TOTP ou code de secours requis"),
});

/** Vérifie un code TOTP, puis à défaut un code de secours ; consomme s'il est de secours. */
async function verifierSecondFacteur(
  admin: { totpSecretEncrypted: string | null; totpBackupCodesHashed: string | null },
  codeSaisi: string
): Promise<{ ok: boolean; nouveauxBackupsJson: string | null }> {
  // 1) TOTP ?
  const secret = decryptSecret(admin.totpSecretEncrypted);
  if (secret) {
    const totpOk = await verifierCodeTotp(secret, codeSaisi);
    if (totpOk) return { ok: true, nouveauxBackupsJson: null };
  }
  // 2) Code de secours ? (consommé si oui)
  const nouveaux = consommerCodeSecours(admin.totpBackupCodesHashed, codeSaisi);
  if (nouveaux) return { ok: true, nouveauxBackupsJson: nouveaux };
  return { ok: false, nouveauxBackupsJson: null };
}

export async function adminMeRoutes(app: FastifyInstance) {
  // Toutes les routes de ce fichier exigent une session admin valide.
  app.addHook("preHandler", requireAdmin);

  /* ─────────── État de la 2FA ─────────── */
  app.get("/api/admin/me/security", async (request) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: {
        email: true,
        name: true,
        role: true,
        totpEnabledAt: true,
        totpSecretEncrypted: true,
        totpBackupCodesHashed: true,
      },
    });
    if (!admin) return { active: false };
    return {
      email: admin.email,
      name: admin.name,
      role: admin.role,
      active: !!admin.totpEnabledAt,
      /* Secret posé mais pas confirmé — permet au front de savoir qu'il
         doit afficher l'étape « saisir le premier code » plutôt que de
         repartir à /setup. */
      enAttenteConfirmation: !!admin.totpSecretEncrypted && !admin.totpEnabledAt,
      backupCodesRestants: admin.totpEnabledAt
        ? compterCodesSecoursRestants(admin.totpBackupCodesHashed)
        : 0,
    };
  });

  /* ─────────── Setup : crée un secret PROVISOIRE + rend le QR code ─────────── */
  app.post("/api/admin/me/security/totp/setup", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { email: true, totpEnabledAt: true },
    });
    if (!admin) return reply.code(404).send({ error: "Admin introuvable" });
    if (admin.totpEnabledAt) {
      /* Déjà activée : /setup ne doit pas écraser un secret actif — ça
         casserait la 2FA sans que l'admin le sache. Pour en changer, il
         faut d'abord désactiver (/disable). */
      return reply.code(409).send({
        error: "Double authentification déjà active. Désactivez-la d'abord pour en poser une autre.",
      });
    }

    const secret = genererSecretTotp();
    await prisma.adminUser.update({
      where: { id: request.auth!.sub },
      data: { totpSecretEncrypted: encryptSecret(secret) },
    });

    const setting = await getSiteSetting();
    const issuer = `${setting.brandPrefix}${setting.brandSuffix} (admin)`;
    const uri = construireUriOtpauth({
      secret,
      label: admin.email,
      issuer,
    });
    const qr = await qrCodeDataUrl(uri);
    return { uri, qr, secret };
  });

  /* ─────────── Enable : confirme le secret + génère les backup codes ─────────── */
  app.post("/api/admin/me/security/totp/enable", async (request, reply) => {
    const parse = CORPS_CODE.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.issues[0]?.message ?? "Corps invalide" });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { email: true, totpSecretEncrypted: true, totpEnabledAt: true },
    });
    if (!admin || !admin.totpSecretEncrypted) {
      return reply.code(409).send({
        error: "Aucun secret provisoire. Lancez d'abord /setup.",
      });
    }
    if (admin.totpEnabledAt) {
      return reply.code(409).send({ error: "Double authentification déjà active." });
    }

    const secret = decryptSecret(admin.totpSecretEncrypted);
    if (!secret) {
      return reply.code(500).send({ error: "Secret illisible. Relancez /setup." });
    }

    const ok = await verifierCodeTotp(secret, parse.data.code);
    if (!ok) {
      return reply.code(400).send({ error: "Code invalide. Vérifiez l'heure de votre téléphone." });
    }

    const { enClair, stockes } = genererCodesSecours();
    await prisma.adminUser.update({
      where: { id: request.auth!.sub },
      data: {
        totpEnabledAt: new Date(),
        totpBackupCodesHashed: serialiserCodesSecours(stockes),
      },
    });

    await logAdminAction(
      request.auth!.sub,
      "ADMIN_2FA_ENABLE",
      "AdminUser",
      request.auth!.sub,
      { email: admin.email }
    );

    /* Les codes ne sortent qu'ici. Insister côté UI : « notez-les
       maintenant, ils ne réapparaîtront JAMAIS ». */
    return { enabled: true, backupCodes: enClair };
  });

  /* ─────────── Disable : désactive, demande mdp + facteur frais ─────────── */
  app.post("/api/admin/me/security/totp/disable", async (request, reply) => {
    const parse = CORPS_DISABLE.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.issues[0]?.message ?? "Corps invalide" });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: {
        email: true,
        passwordHash: true,
        totpEnabledAt: true,
        totpSecretEncrypted: true,
        totpBackupCodesHashed: true,
      },
    });
    if (!admin) return reply.code(404).send({ error: "Admin introuvable" });
    if (!admin.totpEnabledAt) {
      return reply.code(409).send({ error: "Double authentification déjà inactive." });
    }

    const mdpOk = await verifyPassword(parse.data.motDePasse, admin.passwordHash);
    if (!mdpOk) return reply.code(401).send({ error: "Mot de passe incorrect." });

    const { ok, nouveauxBackupsJson } = await verifierSecondFacteur(admin, parse.data.code);
    if (!ok) return reply.code(401).send({ error: "Code incorrect." });

    await prisma.adminUser.update({
      where: { id: request.auth!.sub },
      data: {
        totpEnabledAt: null,
        totpSecretEncrypted: null,
        totpBackupCodesHashed: null,
      },
    });

    await logAdminAction(
      request.auth!.sub,
      "ADMIN_2FA_DISABLE",
      "AdminUser",
      request.auth!.sub,
      { email: admin.email, usedBackupCode: nouveauxBackupsJson !== null }
    );

    return { disabled: true };
  });

  /* ─────────── Backup codes : régénération (invalide les anciens) ─────────── */
  app.post("/api/admin/me/security/totp/backup-codes/regenerate", async (request, reply) => {
    const parse = CORPS_CODE.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.issues[0]?.message ?? "Corps invalide" });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: {
        email: true,
        totpEnabledAt: true,
        totpSecretEncrypted: true,
        totpBackupCodesHashed: true,
      },
    });
    if (!admin) return reply.code(404).send({ error: "Admin introuvable" });
    if (!admin.totpEnabledAt) {
      return reply.code(409).send({ error: "Activez d'abord la double authentification." });
    }

    const { ok } = await verifierSecondFacteur(admin, parse.data.code);
    if (!ok) return reply.code(401).send({ error: "Code incorrect." });

    const { enClair, stockes } = genererCodesSecours();
    await prisma.adminUser.update({
      where: { id: request.auth!.sub },
      data: { totpBackupCodesHashed: serialiserCodesSecours(stockes) },
    });

    await logAdminAction(
      request.auth!.sub,
      "ADMIN_2FA_BACKUP_REGENERATE",
      "AdminUser",
      request.auth!.sub,
      { email: admin.email, count: NOMBRE_CODES_SECOURS }
    );

    return { backupCodes: enClair };
  });

  /* ─────────── Sudo : revérification 2FA → sudo-token court ─────────── */
  app.post("/api/admin/me/security/sudo", async (request, reply) => {
    const parse = CORPS_CODE.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.issues[0]?.message ?? "Corps invalide" });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: {
        totpEnabledAt: true,
        totpSecretEncrypted: true,
        totpBackupCodesHashed: true,
      },
    });
    if (!admin || !admin.totpEnabledAt) {
      return reply.code(409).send({
        error: "La revérification 2FA n'a de sens que si la 2FA est activée.",
      });
    }

    const { ok, nouveauxBackupsJson } = await verifierSecondFacteur(admin, parse.data.code);
    if (!ok) return reply.code(401).send({ error: "Code incorrect." });

    if (nouveauxBackupsJson) {
      /* Code de secours consommé dans le chemin sudo : on l'écrit. Un
         admin qui épuise ses backup codes en mode sudo verra son compteur
         baisser dans /security. */
      await prisma.adminUser.update({
        where: { id: request.auth!.sub },
        data: { totpBackupCodesHashed: nouveauxBackupsJson },
      });
    }

    const sudoToken = signSudoToken(request.auth!.sub);
    return {
      sudoToken,
      expiresInSeconds: sudoTokenTtlSecondes(),
    };
  });
}
