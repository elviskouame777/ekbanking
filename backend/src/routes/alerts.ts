import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { scopeWhereUser } from "../lib/scopeUtilisateurs.js";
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
      /* ⚠️ LE NIVEAU PASSE AVANT LA DATE, ET C'EST LE POINT ENTIER.
         Trié sur la seule date, le plafond ci-dessous ÉVINÇAIT les urgentes.
         MESURÉ : une alerte « fraude en cours, ne communiquez jamais votre
         code », puis vingt annonces ordinaires publiées après elle — un
         titulaire qui n'avait rien fermé (rien ne l'y oblige : l'écran n'en
         montre que deux et renvoie le reste vers un lien) recevait vingt
         NORMALES et PLUS l'urgente. Elle ne s'ouvrait plus en fenêtre, sur
         aucune page, sur aucun appareil, alors qu'elle était toujours active.
         Pire : la fiche du conseiller l'affichait « active, 0 fermeture »,
         ce qui se lit « personne ne l'a encore lue » là où la vérité était
         « plus personne ne peut la recevoir ».
         `level: "desc"` place URGENT avant NORMAL — le tri est alphabétique,
         donc SI un troisième niveau apparaît un jour, ce tri doit être revu :
         c'est la seule chose à savoir avant de toucher à l'énumération. */
      orderBy: [{ level: "desc" }, { createdAt: "desc" }],
      /* Deux plafonds, parce que les deux appels ne servent pas à la même chose.
         L'affichage en tête de page n'a que faire de la 21ᵉ annonce : il n'en
         montre que deux et renvoie au reste. La page « Annonces de votre
         banque », elle, EST le reste — la plafonner au même rang y rendait des
         annonces ACTIVES inatteignables par le moindre écran, alors que le
         texte de la page promet de tout rendre, y compris le déjà fermé. */
      take: toutes ? 200 : 20,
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

  app.get(ADMIN, async (request) => {
    // Un administrateur de banque ne voit que les alertes adressées à ses clients.
    const perimetre = await scopeWhereUser(request);
    const alertes = await prisma.clientAlert.findMany({
      where: "bankId" in perimetre ? { targetUser: perimetre } : {},
      /* ⚠️ `nulls: "first"` N'EST PAS UN DÉTAIL — SANS LUI LA PAGE DEVIENT
         INUTILISABLE À L'USAGE. `deactivatedAt = NULL` désigne l'alerte ACTIVE,
         et Postgres range les NULL en DERNIER sur un tri ASC. Le tri « les
         actives d'abord » faisait donc exactement l'inverse : les retirées
         remontaient, et comme rien n'est jamais supprimé ici, la centième
         retirée finissait par consommer toute la fenêtre. MESURÉ sur la base
         locale : 134 alertes actives, 4 904 retirées, et ZÉRO active dans les
         100 lignes renvoyées. Le conseiller ne voyait plus que des annonces
         mortes, et le bouton « Retirer » n'existant que sur ces lignes, il
         n'avait plus AUCUN moyen d'arrêter l'annonce urgente qu'il venait de
         diffuser à toute la clientèle. */
      orderBy: [{ deactivatedAt: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }],
      take: 100,
      include: {
        targetUser: { select: { firstName: true, lastName: true, customerNumber: true } },
      },
    });

    /* ⚠️ LE COMPTAGE DES FERMETURES PORTE SUR LES 100 LIGNES AFFICHÉES, PAS SUR
       TOUTE LA TABLE. `_count: { select: { dismissals: true } }` faisait
       produire à Prisma une sous-requête NON CORRÉLÉE — un GROUP BY sur
       ClientAlertDismissal ENTIÈRE, calculé avant que le LIMIT 100 ne
       s'applique. Or cette table ne fait que grandir : c'est son principe, une
       ligne par fermeture réelle, conservée comme trace.
       MESURÉ par EXPLAIN ANALYZE sur des tables temporaires calquées :
       200 000 fermetures = 44 ms, 1 000 000 = 203 ms, 3 000 000 = 613 ms, pour
       rendre cent lignes. Croissance strictement linéaire, et cette page est la
       SEULE d'où l'on puisse arrêter une annonce urgente. Un groupBy borné aux
       identifiants réellement affichés retombe sur un parcours d'index. */
    const parAlerte = alertes.length
      ? await prisma.clientAlertDismissal.groupBy({
          by: ["alertId"],
          where: { alertId: { in: alertes.map((a) => a.id) } },
          _count: { _all: true },
        })
      : [];
    const fermeturesDe = new Map(parAlerte.map((f) => [f.alertId, f._count._all]));
    return {
      alertes: alertes.map((a) => ({
        id: a.id,
        title: a.title,
        body: a.body,
        level: a.level,
        cible: a.targetUser
          ? a.targetUser.firstName +
            " " +
            a.targetUser.lastName +
            " (" +
            (a.targetUser.customerNumber ?? "—") +
            ")"
          : "Tous les clients",
        nominative: a.targetUserId !== null,
        endsAt: a.endsAt,
        deactivatedAt: a.deactivatedAt,
        createdAt: a.createdAt,
        createdByName: a.createdByName,
        fermetures: fermeturesDe.get(a.id) ?? 0,
      })),
    };
  });

  /**
   * LE CARNET DES DESTINATAIRES — trois champs, et rien d'autre.
   *
   * Cet écran sert à écrire un titre et un message. Il remplissait pourtant sa
   * liste déroulante avec /api/admin/users, qui rend le dossier COMPLET de
   * toute la clientèle : numéro de pièce d'identité, date et lieu de naissance,
   * adresse, IBAN, soldes — 145 Ko pour 109 clients, MESURÉ, alors que trois
   * champs suffisent. L'appel était correctement autorisé ; il était
   * surdimensionné. Toute capture du trafic de cette page, ou tout script
   * injecté dans le back-office, y trouvait le fichier clientèle entier.
   *
   * Seuls les comptes ACTIVE sont proposés, et c'est le pendant du refus posé
   * plus bas : l'espace client est fermé aux autres, une annonce déposée là
   * n'atteindrait personne. Autant ne pas les offrir au choix.
   */
  app.get(ADMIN + "/destinataires", async (request) => {
    const clients = await prisma.user.findMany({
      where: { ...(await scopeWhereUser(request)), status: "ACTIVE" },
      select: { id: true, firstName: true, lastName: true, customerNumber: true },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
    });
    return { clients };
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
    /* ⚠️ LES SEUILS SONT REVÉRIFIÉS ICI, SUR LE TEXTE RÉELLEMENT PUBLIÉ.
       creationSchema porte ses min(3)/min(5) sur la saisie BRUTE, avant que la
       normalisation n'ait retiré quoi que ce soit ; or elle ne peut que
       raccourcir. MESURÉ : un titre de trois caractères de largeur nulle suivis
       de « ok » et un corps de cinq suivis de « ab » franchissaient les seuils
       et étaient publiés à toute la clientèle sous la forme « ok » / « ab ».
       Le test `!title || !body` seul n'attrapait que la chaîne vide.
       Les PLAFONDS (max 120 / 1000), eux, restent sûrs au premier passage :
       un texte qui ne fait que raccourcir ne peut pas les franchir après coup. */
    if (title.length < 3 || body.length < 5) {
      return reply.code(400).send({
        error:
          "Une fois nettoyé de ses caractères invisibles, ce texte est trop court : " +
          "il faut au moins 3 caractères de titre et 5 de message.",
      });
    }

    const perimetre = await scopeWhereUser(request);
    if ("bankId" in perimetre && !targetUserId) {
      return reply.code(403).send({ error: "Choisissez un client de votre banque." });
    }
    if (targetUserId) {
      const cible = await prisma.user.findFirst({
        where: { ...perimetre, id: targetUserId },
        select: { id: true, status: true, firstName: true, lastName: true },
      });
      if (!cible) return reply.code(404).send({ error: "Client introuvable" });
      /* ON REFUSE D'ÉCRIRE À QUELQU'UN QUI NE POURRA PAS LIRE.
         requireClient rejette tout titulaire dont le statut n'est pas ACTIVE
         (lib/auth.ts) : une annonce adressée à un compte en attente, rejeté,
         suspendu ou clos était acceptée avec un franc « Alerte diffusée. »,
         déposait sa notification, écrivait sa ligne d'audit — et n'atteignait
         jamais personne. Le pire cas est le plus probable : « votre dossier est
         bloqué, appelez-nous » envoyé précisément à un compte suspendu.
         Mieux vaut un refus lisible tout de suite qu'un accusé de diffusion
         mensonger. Le conseiller garde la messagerie et le téléphone. */
      if (cible.status !== "ACTIVE") {
        return reply.code(400).send({
          error:
            `${cible.firstName} ${cible.lastName} ne peut pas recevoir d'alerte : ` +
            `son compte est « ${cible.status} », et l'espace client lui est fermé. ` +
            `Une annonce affichée dans un espace inaccessible n'atteint personne.`,
        });
      }
    }
    if (endsAt && endsAt.getTime() <= Date.now()) {
      return reply.code(400).send({ error: "La date de fin doit être postérieure à maintenant." });
    }
    /* ⚠️ BORNE HAUTE — ET LE DÉFAUT QU'ELLE FERME DÉPENDAIT DU FUSEAU HORAIRE.
       Pour dire « pas de fin », on tape volontiers 31/12/9999. La page convertit
       correctement l'heure LOCALE en instant réel ; mais dans tout fuseau à
       décalage négatif cette conversion franchit l'an 10000 et produit une date
       ISO à année étendue (« +010000-01-01T04:59:00.000Z »), que Postgres ne
       sait pas ranger. `z.coerce.date()` l'acceptait, le test ci-dessus la
       laissait passer, et c'est l'écriture qui explosait : 500 « Internal Server
       Error » sans un mot sur le champ en cause, annonce non diffusée.
       MESURÉ : le même geste réussit à Abidjan (UTC+0) et échoue à Montréal.
       Un refus lisible vaut mieux qu'une panne qui dépend d'où l'on se trouve.
       Le plafond est volontairement large : ce n'est pas une règle de gestion,
       c'est la limite de ce que la base sait stocker. */
    const AN_9999 = Date.UTC(9999, 11, 31, 23, 59, 59);
    if (endsAt && endsAt.getTime() > AN_9999) {
      return reply.code(400).send({
        error:
          "Cette date de fin est trop lointaine. Pour une annonce sans échéance, " +
          "laissez le champ vide : elle restera affichée jusqu'à ce que vous la retiriez.",
      });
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
