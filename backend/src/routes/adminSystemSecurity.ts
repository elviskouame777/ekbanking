import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, requireAdminSudo } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notifierTelegram } from "../lib/telegram.js";
import { env } from "../lib/env.js";

/**
 * SÉCURITÉ DU SYSTÈME — RÉSERVÉ AUX SUPERADMIN.
 *
 * Deux opérations à fort impact :
 *
 *  1. Rotation du secret JWT. Le serveur doit déjà avoir été redémarré
 *     avec JWT_SECRET_CURRENT = nouveau et JWT_SECRET_PREVIOUS = ancien
 *     (voir env.ts et le README). Ce bouton pose simplement la fenêtre
 *     d'acceptation du PREVIOUS (12 h par défaut) — les sessions
 *     signées avec l'ancien secret continuent de marcher jusqu'à leur
 *     expiration naturelle, SANS déconnexion de masse.
 *
 *  2. Kill-switch global. Pose TokenSetting.{client,admin}InvalidBefore
 *     à now(), ce qui invalide tous les JWT émis avant cette date,
 *     peu importe leur signature. Un seul check SQL, propagé en 30 s
 *     maximum à tous les workers via le cache de tokenSettings.ts.
 *
 * SUDO OBLIGATOIRE. Les routes exigent requireAdminSudo en plus de
 * requireAdmin, parce que ce sont exactement les actions qu'un
 * attaquant qui a volé une session admin voudrait faire (en inverse :
 * désactiver un kill-switch, ou poser un PREVIOUS illégitime pour
 * étendre la validité d'un jeton forgé). La 2FA doit donc être
 * activée sur le compte du SUPERADMIN qui les manipule — sinon
 * requireAdminSudo laisse passer, et c'est au SUPERADMIN d'avoir
 * activé sa 2FA avant d'avoir à s'en servir en crise.
 *
 * TRACE. Chaque action écrit dans AuditLog ET notifie Telegram :
 * aucune de ces opérations ne doit pouvoir se faire en silence.
 */

const FENETRE_ROTATION_MS = 12 * 60 * 60 * 1000;

export async function adminSystemSecurityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);
  /* Sudo s'applique à TOUTES les routes de ce fichier : il n'y a que
     des endpoints à fort impact ici. Pas de liste blanche à maintenir. */
  app.addHook("preHandler", requireAdminSudo);

  /* ─────────── Lecture : état actuel + secrets côté .env ─────────── */
  app.get("/api/admin/system/security/jwt", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { role: true },
    });
    if (!admin || admin.role !== "SUPERADMIN") {
      return reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
    }

    /* Lecture DIRECTE (pas le cache) : l'UI doit voir l'effet d'un
       POST précédent du MÊME admin sans attendre le TTL de 30 s. Les
       requêtes d'AUTHENTIFICATION, elles, passent par le cache — c'est
       voulu (coût amortis sur les milliers de /me, /balances…). */
    const row = await prisma.tokenSetting.findUnique({ where: { id: 1 } });
    const settings = row ?? {
      clientInvalidBefore: null,
      adminInvalidBefore: null,
      previousSecretAcceptedUntil: null,
      lastRotationAt: null,
      lastRotationBy: null,
    };
    const maintenant = Date.now();
    const rotationActive =
      settings.previousSecretAcceptedUntil !== null &&
      settings.previousSecretAcceptedUntil.getTime() > maintenant;

    return {
      /* Est-ce que l'exploitant a chargé un PREVIOUS dans son .env ?
         On ne RÉVÈLE PAS la valeur — juste sa présence. Ça permet au
         bouton « Démarrer la rotation » de ne s'activer que si
         PREVIOUS est effectivement chargé. */
      previousSecretPresent: !!env.jwtSecretPrevious,
      rotationActive,
      previousSecretAcceptedUntil: settings.previousSecretAcceptedUntil,
      lastRotationAt: settings.lastRotationAt,
      lastRotationBy: settings.lastRotationBy,
      clientInvalidBefore: settings.clientInvalidBefore,
      adminInvalidBefore: settings.adminInvalidBefore,
    };
  });

  /* ─────────── Démarrer la fenêtre de rotation ─────────── */
  app.post("/api/admin/system/security/jwt/start-rotation", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { role: true, name: true, email: true },
    });
    if (!admin || admin.role !== "SUPERADMIN") {
      return reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
    }

    if (!env.jwtSecretPrevious) {
      /* PREVIOUS pas chargé → la rotation n'aurait pas de filet :
         tous les jetons d'avant le redémarrage seraient refusés sur
         le champ. Refuser ici évite une déconnexion de masse
         accidentelle. */
      return reply.code(409).send({
        error:
          "JWT_SECRET_PREVIOUS n'est pas chargé en env. Redémarrez le serveur avec " +
          "JWT_SECRET_CURRENT (nouveau) ET JWT_SECRET_PREVIOUS (ancien) avant de démarrer " +
          "la rotation.",
      });
    }

    const fin = new Date(Date.now() + FENETRE_ROTATION_MS);
    await prisma.tokenSetting.update({
      where: { id: 1 },
      data: {
        previousSecretAcceptedUntil: fin,
        lastRotationAt: new Date(),
        lastRotationBy: request.auth!.sub,
      },
    });

    await logAdminAction(
      request.auth!.sub,
      "JWT_ROTATION_STARTED",
      "TokenSetting",
      "1",
      { previousUntil: fin.toISOString(), by: admin.email }
    );
    notifierTelegram("securite", "Rotation du secret JWT démarrée", [
      { label: "Démarrée par", valeur: admin.name || admin.email },
      { label: "Fenêtre PREVIOUS", valeur: `jusqu'à ${fin.toLocaleString("fr-FR")}` },
      "N'oubliez PAS de retirer JWT_SECRET_PREVIOUS du .env et de redémarrer après la fenêtre.",
    ]);

    return { ok: true, previousSecretAcceptedUntil: fin };
  });

  /* ─────────── Arrêter la fenêtre de rotation (si démarrée par erreur) ─────────── */
  app.post("/api/admin/system/security/jwt/cancel-rotation", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { role: true, name: true, email: true },
    });
    if (!admin || admin.role !== "SUPERADMIN") {
      return reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
    }

    await prisma.tokenSetting.update({
      where: { id: 1 },
      data: { previousSecretAcceptedUntil: null },
    });

    await logAdminAction(
      request.auth!.sub,
      "JWT_ROTATION_CANCELED",
      "TokenSetting",
      "1",
      { by: admin.email }
    );

    return { ok: true };
  });

  /* ─────────── Kill-switch global par rôle ─────────── */
  const CORPS_KILL = z.object({
    role: z.enum(["CLIENT", "ADMIN", "ALL"]),
    raison: z.string().trim().min(1, "Un motif est obligatoire — il part dans AuditLog.").max(300),
  });

  app.post("/api/admin/system/security/invalidate-sessions", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { role: true, name: true, email: true },
    });
    if (!admin || admin.role !== "SUPERADMIN") {
      return reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
    }

    const parse = CORPS_KILL.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.issues[0]?.message ?? "Corps invalide" });
    }
    const { role, raison } = parse.data;

    const maintenant = new Date();
    const data: { clientInvalidBefore?: Date; adminInvalidBefore?: Date } = {};
    if (role === "CLIENT" || role === "ALL") data.clientInvalidBefore = maintenant;
    if (role === "ADMIN" || role === "ALL") data.adminInvalidBefore = maintenant;

    await prisma.tokenSetting.update({ where: { id: 1 }, data });

    await logAdminAction(
      request.auth!.sub,
      "SESSIONS_INVALIDATED",
      "TokenSetting",
      "1",
      { role, raison, by: admin.email }
    );
    notifierTelegram("securite", `Sessions ${role} invalidées en masse`, [
      { label: "Décidé par", valeur: admin.name || admin.email },
      { label: "Portée", valeur: role },
      { label: "Motif", valeur: raison },
      "Toutes les sessions concernées seront refusées dans les 30 s (TTL du cache).",
    ]);

    return { ok: true, invalidatedAt: maintenant, role };
  });
}
