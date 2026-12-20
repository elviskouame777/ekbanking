import type { FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "./prisma.js";

/**
 * SCOPE DES UTILISATEURS PAR BANQUE.
 *
 * Point unique où se décide ce qu'un admin a le droit de voir parmi
 * les clients. Trois régimes selon qui demande :
 *
 *   SUPERADMIN            → voit TOUT (peu importe sa propre bankId)
 *                           Rôle transversal, par définition.
 *
 *   ADMIN affilié         → voit UNIQUEMENT les clients de sa banque
 *       (bankId != null)    where: { bankId: admin.bankId }
 *
 *   ADMIN non affilié     → voit TOUT (admin « système » historique,
 *       (bankId = null)     ou admin fraichement créé pas encore affilié).
 *                           C'est VOLONTAIRE : forcer le cloisonnement
 *                           suppose que TOUS les admins aient été affiliés
 *                           — pour y arriver, un SUPERADMIN doit avoir
 *                           pensé à chaque cas. Un filtre qui, en
 *                           attendant, cache tout n'aide personne (il
 *                           bloque le quotidien) et pousse à retirer
 *                           la fonctionnalité plutôt qu'à l'adopter.
 *                           Pour forcer le cloisonnement, le SUPERADMIN
 *                           doit explicitement affilier chaque admin.
 *
 * APPEL. Deux helpers :
 *   · `scopeWhereUser(request)` → renvoie un fragment `where` à FUSIONNER
 *     dans le where d'une requête de LISTING : `{ ...scope, status: ... }`
 *   · `requireClientAccessible(request, reply, userId)` → vérifie qu'un
 *     admin a le droit d'agir sur CE client. Renvoie le User (ou null si
 *     réponse 403/404 déjà envoyée — retourner tôt côté caller).
 *
 * POURQUOI DEUX HELPERS. Le `where` suffit pour les LISTES ; pour une
 * ACTION ciblée (`/users/:id/approve`), il faut aussi protéger contre
 * la tentative d'un admin de la banque X qui tape l'URL d'un client
 * de la banque Y. Un même `where` sur findUnique ne ferait pas l'affaire
 * (findUnique n'accepte que la clé primaire), d'où un helper dédié.
 */

/** Ce qu'on cache de la DB pour un admin donné, mémorisé sur la requête. */
interface InfoAdmin {
  role: "SUPERADMIN" | "ADMIN";
  bankId: string | null;
}

/**
 * Lit (et met en cache sur la requête) les infos nécessaires au scope :
 * rôle et banque d'affiliation.
 */
async function lireInfoAdmin(request: FastifyRequest): Promise<InfoAdmin | null> {
  const requeteCachee = request as FastifyRequest & { _infoAdminCache?: InfoAdmin };
  if (requeteCachee._infoAdminCache) return requeteCachee._infoAdminCache;

  const sub = request.auth?.sub;
  if (!sub) return null;

  const admin = await prisma.adminUser.findUnique({
    where: { id: sub },
    select: { role: true, bankId: true },
  });
  if (!admin) return null;

  requeteCachee._infoAdminCache = admin;
  return admin;
}

/**
 * Renvoie le fragment `where` à fusionner dans une requête de listing User.
 *   · SUPERADMIN ou ADMIN non affilié → objet vide (pas de restriction)
 *   · ADMIN affilié → { bankId: admin.bankId }
 *
 * Usage :
 *   const scope = await scopeWhereUser(request);
 *   const users = await prisma.user.findMany({ where: { ...scope, status } });
 */
export async function scopeWhereUser(request: FastifyRequest): Promise<Record<string, unknown>> {
  const info = await lireInfoAdmin(request);
  if (!info) return {};
  if (info.role === "SUPERADMIN") return {};
  if (info.bankId === null) return {};
  return { bankId: info.bankId };
}

/**
 * Vérifie qu'un admin a le droit d'agir sur CE client. Envoie la
 * réponse d'erreur si non (404 pour ne pas dévoiler l'existence d'un
 * client qui n'est pas dans son périmètre), et renvoie null. Sinon
 * renvoie le User trouvé pour que la route n'ait pas à le re-requêter.
 *
 * Exemple d'intégration :
 *
 *   app.post("/api/admin/users/:id/approve", async (request, reply) => {
 *     const user = await requireClientAccessible(
 *       request, reply, (request.params as { id: string }).id
 *     );
 *     if (!user) return;         // réponse déjà envoyée par le helper
 *     ... logique métier ...
 *   });
 */
export async function requireClientAccessible(
  request: FastifyRequest,
  reply: FastifyReply,
  userId: string
): Promise<{ id: string; bankId: string | null } | null> {
  const info = await lireInfoAdmin(request);
  if (!info) {
    reply.code(401).send({ error: "Session invalide." });
    return null;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, bankId: true },
  });
  if (!user) {
    reply.code(404).send({ error: "Client introuvable" });
    return null;
  }
  /* SUPERADMIN ou ADMIN non affilié : accès total. */
  if (info.role === "SUPERADMIN" || info.bankId === null) return user;
  /* ADMIN affilié : la banque doit coïncider. 404 et non 403 pour ne
     pas dévoiler l'existence d'un client dans une autre banque. */
  if (user.bankId !== info.bankId) {
    reply.code(404).send({ error: "Client introuvable" });
    return null;
  }
  return user;
}

/**
 * Pour les KPI et compteurs : renvoie la bankId à filtrer, ou null si
 * l'admin voit TOUT. Plus pratique que scopeWhereUser quand on construit
 * manuellement plusieurs count().
 */
export async function bankIdPourFiltrage(request: FastifyRequest): Promise<string | null> {
  const info = await lireInfoAdmin(request);
  if (!info) return null;
  if (info.role === "SUPERADMIN") return null;
  return info.bankId;
}
