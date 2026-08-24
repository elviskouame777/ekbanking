import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { normaliserTexteSaisi, normaliserLigneSaisie } from "../lib/texteSaisi.js";

/**
 * ALERTES CLIENTS — la banque s'adresse à L'ÉCRAN, pas à la boîte de réception.
 *
 * ⚠️ LA RÈGLE QUI PRIME SUR TOUT LE RESTE
 * Une alerte ne doit JAMAIS empêcher un titulaire d'atteindre son argent.
 * C'est pourquoi le serveur ne connaît que deux niveaux — NORMAL et URGENT —
 * et AUCUN champ « bloquant » ou « non refermable ». Un état que le schéma ne
 * sait pas représenter est un état qu'aucun écran ne peut produire par mégarde.
 * Le niveau commande la FORME (bannière ou fenêtre), jamais le droit de fermer.
 * « Persistante » veut dire « elle revient à la visite suivante », rien de plus.
 *
 * DEUX TABLES, ET PAS UNE LIGNE PAR CLIENT. Une diffusion à tous est UNE ligne
 * sans destinataire ; seules les fermetures RÉELLES en créent une. Une banque
 * de dix mille titulaires n'écrit donc pas dix mille lignes par annonce.
 */

const CLIENT = "/api/client/alerts";
const ADMIN = "/api/admin/alerts";

const NIVEAUX = ["NORMAL", "URGENT"] as const;

const creationSchema = z.object({
  title: z.string().trim().min(3, "Titre trop court").max(120),
  body: z.string().trim().min(5, "Message trop court").max(1000),
  level: z.enum(NIVEAUX).default("NORMAL"),
  /** Absent ou null = diffusion à TOUS. Sinon, alerte nominative. */
  targetUserId: z.string().uuid().nullish(),
  /** Fin d'affichage. Une annonce de maintenance encore visible trois mois
   *  plus tard décrédibilise toutes les suivantes. */
  endsAt: z.coerce.date().nullish(),
});

/** Ce que le titulaire a le droit de lire : jamais l'auteur, jamais la cible. */
function vueClient(a: { id: string; title: string; body: string; level: string; createdAt: Date }) {
  return { id: a.id, title: a.title, body: a.body, level: a.level, createdAt: a.createdAt };
}

async function clientAlertRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * Les alertes que CE titulaire doit voir.
   *
   * Le filtre est fait EN SQL et non après coup : une alerte nominative
   * destinée à quelqu'un d'autre ne doit pas transiter par le serveur pour
   * être écartée ensuite — elle ne doit jamais être lue.
   */
  app.get(CLIENT, async (request, reply) => {
    const userId = request.auth!.sub;
    const { inclureFermees } = request.query as { inclureFermees?: string };
    const toutes = inclureFermees === "1";

    const maintenant = new Date();
    const alertes = await prisma.clientAlert.findMany({
      where: {
        deactivatedAt: null,
        OR: [{ endsAt: null }, { endsAt: { gt: maintenant } }],
        AND: [
          // Diffusion générale, ou nominative pour CE titulaire.
          { OR: [{ targetUserId: null }, { targetUserId: userId }] },
          /* ICI SE JOUE « PERSISTANTE » CONTRE « FACILE À FERMER ».
             Une NORMALE fermée ne revient jamais. Une URGENTE revient à
             chaque VISITE tant qu'elle est active : c'est la seule chose que
             le mot « persistante » désigne, et elle ne coûte jamais au client
             l'accès à ses comptes — la fenêtre garde ses trois sorties.
             La fermeture reste ENREGISTRÉE dans les deux cas : le conseiller
             doit pouvoir dire combien de titulaires ont vu l'annonce, y
             compris pour une urgente qu'ils reverront demain.
             Le filet de visite est côté navigateur (sessionStorage) : sans
             lui, la fenêtre se rouvrirait à chaque page de la même visite. */
          ...(toutes
            ? []
            : [{ OR: [{ level: "URGENT" as const }, { dismissals: { none: { userId } } }] }]),
        ],
      },
      orderBy: [{ createdAt: "desc" }],
      take: 20,
      select: { id: true, title: true, body: true, level: true, createdAt: true },
    });

    /* Pas de cache : une annonce retirée doit disparaître à la visite suivante,
       et une nouvelle apparaître sans que le client vide quoi que ce soit. */
    reply.header("Cache-Control", "no-store");
    return { alertes: alertes.map(vueClient) };
  });

  /**
   * Fermeture — enregistrée PAR TITULAIRE ET PAR ALERTE, donc côté serveur.
   *
   * Une fermeture qui ne vivrait que dans le navigateur reviendrait sur chaque
   * autre appareil : « facile à fermer » deviendrait « se rouvre sans cesse ».
   * `upsert` sur la contrainte unique : fermer deux fois n'est pas une erreur,
   * c'est un double clic.
   */
  app.post(CLIENT + "/:id/dismiss", async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = request.auth!.sub;

    /* On vérifie que l'alerte LE CONCERNE avant d'enregistrer. Sans ce test,
       n'importe quel identifiant deviné créerait une ligne de fermeture, et le
       nombre de fermetures d'une alerte nominative dirait qui l'a reçue. */
    const visible = await prisma.clientAlert.findFirst({
      where: { id, OR: [{ targetUserId: null }, { targetUserId: userId }] },
      select: { id: true },
    });
    if (!visible) return reply.code(404).send({ error: "Alerte introuvable" });

    await prisma.clientAlertDismissal.upsert({
      where: { alertId_userId: { alertId: id, userId } },
      create: { alertId: id, userId },
      update: {},
    });
    return reply.send({ ok: true });
  });
}

async function adminAlertRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  app.get(ADMIN, async () => {
    const alertes = await prisma.clientAlert.findMany({
      orderBy: [{ deactivatedAt: "asc" }, { createdAt: "desc" }],
      take: 100,
      include: {
        targetUser: { select: { firstName: true, lastName: true, customerNumber: true } },
        _count: { select: { dismissals: true } },
      },
    });
    return {
      alertes: alertes.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body,
        level: a.level,
        cible: a.targetUser
          ? a.targetUser.firstName + " " + a.targetUser.lastName +
            " (" + (a.targetUser.customerNumber ?? "—") + ")"
          : "Tous les clients",
        nominative: a.targetUserId !== null,
        endsAt: a.endsAt,
        deactivatedAt: a.deactivatedAt,
        createdAt: a.createdAt,
        createdByName: a.createdByName,
        fermetures: a._count.dismissals,
      })),
    };
  });

  app.post(ADMIN, async (request, reply) => {
    const parsed = creationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Alerte invalide" });
    }
    const { level, targetUserId, endsAt } = parsed.data;

    /* MÊME NORMALISATION QUE LES MESSAGES. Le texte est saisi par un
       administrateur et lu par TOUS les clients : les caractères de
       renversement d'écriture d'Unicode y feraient LIRE autre chose que ce qui
       est enregistré — sur une annonce portant une date ou un montant, c'est
       exactement le piège déjà corrigé dans la messagerie. */
    const title = normaliserLigneSaisie(parsed.data.title);
    const body = normaliserTexteSaisi(parsed.data.body);
    if (!title || !body) {
      return reply.code(400).send({ error: "Le titre et le message doivent contenir du texte lisible." });
    }

    if (targetUserId) {
      const cible = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true } });
      if (!cible) return reply.code(404).send({ error: "Client introuvable" });
    }
    if (endsAt && endsAt.getTime() <= Date.now()) {
      return reply.code(400).send({ error: "La date de fin doit être postérieure à maintenant." });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { name: true },
    });

    const alerte = await prisma.clientAlert.create({
      data: {
        title,
        body,
        level,
        targetUserId: targetUserId ?? null,
        endsAt: endsAt ?? null,
        createdById: request.auth!.sub,
        /* Le nom est FIGÉ à la création : un conseiller renommé — ou parti — ne
           doit pas changer la signature d'une annonce déjà diffusée. */
        createdByName: admin?.name ?? null,
      },
    });

    /* UNE ANNONCE NOMINATIVE LAISSE AUSSI UNE TRACE DANS LA CLOCHE.
       Une bannière se ferme d'un geste, et une fenêtre urgente s'ouvre
       justement au moment où l'on cherche autre chose : le titulaire referme,
       puis se demande ce qu'on lui voulait. La notification lui rend ce
       message à l'endroit où l'on va chercher ce qu'on a manqué.
       SEULEMENT pour un destinataire unique — c'est UNE ligne. Une diffusion
       à toute la clientèle en écrirait autant que de clients, et ce modèle
       existe précisément pour ne pas le faire ; sa trace à elle est la liste
       « Annonces de votre banque », qui relit les alertes sans rien écrire.
       `notify()` avale ses propres erreurs : une cloche muette ne doit jamais
       empêcher la diffusion de l'annonce elle-même. */
    if (targetUserId) {
      await notify(targetUserId, "BANK_ALERT", title, body, "/app/notifications.html");
    }

    await logAdminAction(request.auth!.sub, "CREATE_CLIENT_ALERT", "ClientAlert", alerte.id, {
      titre: title,
      niveau: level,
      destinataire: targetUserId ?? "TOUS",
      finAffichage: endsAt ?? null,
    });

    return reply.code(201).send({ id: alerte.id, message: "Alerte diffusée." });
  });

  app.post(ADMIN + "/:id/deactivate", async (request, reply) => {
    const { id } = request.params as { id: string };

    /* Revendication conditionnelle, et non lecture-puis-écriture : deux
       conseillers sur le même écran ne doivent pas se recouvrir. */
    const claim = await prisma.clientAlert.updateMany({
      where: { id, deactivatedAt: null },
      data: { deactivatedAt: new Date(), deactivatedById: request.auth!.sub },
    });
    if (claim.count === 0) {
      const existe = await prisma.clientAlert.findUnique({ where: { id }, select: { id: true } });
      if (!existe) return reply.code(404).send({ error: "Alerte introuvable" });
      return reply.code(409).send({ error: "Cette alerte est déjà retirée." });
    }

    await logAdminAction(request.auth!.sub, "DEACTIVATE_CLIENT_ALERT", "ClientAlert", id);
    return reply.send({ message: "Alerte retirée. Les clients ne la voient plus." });
  });
}

export async function alertRoutes(app: FastifyInstance) {
  await app.register(clientAlertRoutes);
  await app.register(adminAlertRoutes);
}
