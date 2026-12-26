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

/* ═══════════════════════════════════════════════════════════════════════
   VERROU CENTRAL D'UN ADMINISTRATEUR RATTACHÉ À UNE BANQUE.

   Appelé par requireAdmin, donc sur TOUTE route d'administration. Il refuse
   par défaut : une route ajoutée demain reste fermée aux administrateurs de
   banque tant qu'elle n'est pas déclarée ici, au lieu de leur ouvrir les
   données des autres banques.
   ═══════════════════════════════════════════════════════════════════════ */

/** Listes qui filtrent elles-mêmes par banque. */
const LISTES_FILTREES = new Set([
  "GET /api/admin/kpi",
  "GET /api/admin/users",
  "GET /api/admin/transfers",
  "GET /api/admin/cards",
  "GET /api/admin/client-documents",
  "GET /api/admin/messages",
  "GET /api/admin/messages/count",
  "GET /api/admin/beneficiaries",
  "GET /api/admin/alerts",
  "GET /api/admin/alerts/destinataires",
  "POST /api/admin/alerts",
  "GET /api/admin/site/currencies",
]);

/** Les transferts d'une banque : ceux que ses clients émettent, ou reçoivent de l'extérieur. */
export function transfertsDeLaBanque(bankId: string) {
  return {
    OR: [
      { fromAccount: { user: { bankId } } },
      { fromAccountId: null, toAccount: { user: { bankId } } },
    ],
  };
}

type Proprietaires = (id: string, url: string) => Promise<Array<string | null | undefined>>;

const COMPTE = { select: { user: { select: { bankId: true } } } } as const;

/** Pour chaque famille de routes visant un objet : à quelle(s) banque(s) il appartient. */
const RESSOURCES: Array<[string, Proprietaires]> = [
  [
    "/api/admin/users/:id",
    async (id) => [
      (await prisma.user.findUnique({ where: { id }, select: { bankId: true } }))?.bankId,
    ],
  ],
  [
    "/api/admin/accounts/:id",
    async (id) => [
      (await prisma.account.findUnique({ where: { id }, select: COMPTE.select }))?.user.bankId,
    ],
  ],
  [
    "/api/admin/ledger/:entryId",
    async (id) => [
      (await prisma.ledgerEntry.findUnique({ where: { id }, select: { account: COMPTE } }))?.account
        .user.bankId,
    ],
  ],
  [
    "/api/admin/cards/:id",
    async (id) => [
      (await prisma.card.findUnique({ where: { id }, select: { account: COMPTE } }))?.account.user
        .bankId,
    ],
  ],
  [
    "/api/admin/client-documents/:id",
    async (id) => [
      (await prisma.clientDocument.findUnique({ where: { id }, select: COMPTE.select }))?.user
        .bankId,
    ],
  ],
  [
    "/api/admin/messages/:id",
    async (id) => [
      (await prisma.message.findUnique({ where: { id }, select: { conversation: COMPTE } }))
        ?.conversation.user.bankId,
    ],
  ],
  [
    "/api/admin/beneficiaries/:id",
    async (id) => [
      (await prisma.beneficiary.findUnique({ where: { id }, select: COMPTE.select }))?.user.bankId,
    ],
  ],
  [
    "/api/admin/alerts/:id",
    async (id) => [
      (
        await prisma.clientAlert.findUnique({
          where: { id },
          select: { targetUser: { select: { bankId: true } } },
        })
      )?.targetUser?.bankId,
    ],
  ],
  [
    "/api/admin/transfers/:id",
    async (id, url) => {
      const t = await prisma.transfer.findUnique({
        where: { id },
        select: { fromAccount: COMPTE, toAccount: COMPTE },
      });
      const cotes = [t?.fromAccount, t?.toAccount].flatMap((c) => (c ? [c.user.bankId] : []));
      // Supprimer un virement touche les deux comptes : il faut posséder les deux.
      return /\/(delete|deletion-impact)$/.test(url) ? cotes : cotes.slice(0, 1);
    },
  ],
];

/** `null` si la route est permise à l'administrateur de `bankId`, sinon le refus à renvoyer. */
export async function refusHorsPerimetre(
  request: FastifyRequest,
  bankId: string
): Promise<{ code: number; error: string } | null> {
  const url = request.routeOptions?.url ?? "";
  const methode = request.method === "HEAD" ? "GET" : request.method;

  // Son profil, son mot de passe, sa double authentification.
  if (/^\/api\/admin\/(profile|me)(\/|$)/.test(url)) return null;
  if (LISTES_FILTREES.has(`${methode} ${url}`)) return null;

  const ressource = RESSOURCES.find(([m]) => url === m || url.startsWith(`${m}/`));
  if (ressource) {
    const params = request.params as { id?: string; entryId?: string };
    const banques = await ressource[1](params.id ?? params.entryId ?? "", url);
    // Objet inconnu ou d'une autre banque : même réponse, pour ne rien dévoiler.
    return banques.length > 0 && banques.every((b) => b === bankId)
      ? null
      : { code: 404, error: "Introuvable" };
  }
  return { code: 403, error: "Réservé à l'administrateur principal." };
}
