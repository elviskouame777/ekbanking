import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient } from "../lib/auth.js";

/**
 * Boîte de réception du client : messages déposés par la banque
 * (ouverture de compte, document téléchargé, virement, carte, sécurité…).
 *
 * Les notifications sont ÉCRITES ailleurs, par lib/notifications.ts. Ce routeur
 * ne fait que les lire et les marquer comme lues — toujours pour request.auth.sub,
 * jamais pour un identifiant d'utilisateur fourni par le client.
 */

const MAX_ITEMS = 100;

const listQuerySchema = z.object({
  // ?unread=1 (ou true) : ne renvoie que les non lues.
  unread: z
    .union([z.literal("1"), z.literal("true"), z.literal("0"), z.literal("false")])
    .optional(),
});

const idParamSchema = z.object({ id: z.string().uuid() });

export async function notificationRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /** Liste des notifications du client, plus récentes d'abord (100 max). */
  app.get("/api/client/notifications", async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const unreadOnly = parsed.data.unread === "1" || parsed.data.unread === "true";

    return prisma.notification.findMany({
      where: {
        userId: request.auth!.sub,
        ...(unreadOnly ? { readAt: null } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: MAX_ITEMS,
      select: {
        id: true,
        type: true,
        title: true,
        body: true,
        href: true,
        readAt: true,
        createdAt: true,
      },
    });
  });

  /**
   * Compteur de la pastille. Appelé à chaque chargement de page et en rafraîchissement :
   * un simple count sur l'index [userId, readAt], aucune donnée transportée.
   */
  app.get("/api/client/notifications/count", async (request, reply) => {
    const unread = await prisma.notification.count({
      where: { userId: request.auth!.sub, readAt: null },
    });
    reply.header("Cache-Control", "no-store");
    return { unread };
  });

  /** Marque UNE notification comme lue. La propriété est vérifiée par le where. */
  app.post("/api/client/notifications/:id/read", async (request, reply) => {
    const parsed = idParamSchema.safeParse(request.params);
    if (!parsed.success) return reply.code(404).send({ error: "Notification introuvable" });

    // updateMany filtre sur userId : une notification qui n'appartient pas au
    // demandeur ne peut pas être touchée, et ne se distingue pas d'une inexistante.
    const { count } = await prisma.notification.updateMany({
      where: { id: parsed.data.id, userId: request.auth!.sub, readAt: null },
      data: { readAt: new Date() },
    });

    if (count === 0) {
      const exists = await prisma.notification.findFirst({
        where: { id: parsed.data.id, userId: request.auth!.sub },
        select: { id: true, readAt: true },
      });
      if (!exists) return reply.code(404).send({ error: "Notification introuvable" });
      // Déjà lue : l'opération est idempotente, pas une erreur.
      return reply.send({ ok: true, id: exists.id, readAt: exists.readAt });
    }

    return reply.send({ ok: true, id: parsed.data.id });
  });

  /** Marque toutes les notifications non lues du client comme lues. */
  app.post("/api/client/notifications/read-all", async (request, reply) => {
    const { count } = await prisma.notification.updateMany({
      where: { userId: request.auth!.sub, readAt: null },
      data: { readAt: new Date() },
    });
    return reply.send({ ok: true, marquees: count });
  });
}
