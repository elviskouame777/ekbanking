import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, requireClient } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { referenceVirement } from "../lib/identifiers.js";
import { notifierTelegram, nomAdmin, compteMasque, montantLisible } from "../lib/telegram.js";

/* ═══════════════════════════════════════════════════════════════════════════
   CLÔTURE DE COMPTE — le client DEMANDE, la banque DÉCIDE

   CE FICHIER N'EFFACE RIEN, ET NE PEUT RIEN EFFACER.
   Aucune instruction `delete` n'y figure. Une clôture est une TRANSITION
   D'ÉTAT : la ligne User survit, ses comptes survivent, son grand livre, ses
   virements, ses cartes et les pièces de son dossier survivent. C'est ce
   qu'exige la conservation des écritures d'un établissement (usuellement cinq
   ans après la clôture), et c'est aussi ce que le schéma impose déjà :
   Account_userId_fkey est ON DELETE RESTRICT — Postgres REFUSE de supprimer un
   titulaire qui a le moindre compte. Supprimer la ligne User serait la faute la
   plus grave possible ; elle n'est ni écrite ni atteignable.

   EFFET COMPTABLE NUL — c'est ce qui rend la clôture sûre.
   lib/ledger.ts n'est ni importé ni appelé ici. AUCUNE écriture n'est créée,
   modifiée ni supprimée, ni à la clôture d'un compte, ni à celle de la
   relation. La conséquence est directe et assumée : un compte ne peut pas être
   clôturé avec de l'argent dessus, puisque le vider exigerait précisément
   d'écrire au grand livre. Voir « SOLDE NON NUL » ci-dessous.

   ═══════════════════════════════════════════════════════════════════════════
   LES CINQ ARBITRAGES, ET LEUR JUSTIFICATION
   ═══════════════════════════════════════════════════════════════════════════

   1. SOLDE NON NUL → REFUS DE LA CLÔTURE.
      Vider un compte, c'est créer un DÉBIT et un CRÉDIT (lib/ledger.ts). La
      clôture n'a pas à inventer un chemin parallèle pour déplacer de l'argent :
      le titulaire vire son solde par la voie normale — POST /api/client/
      transfers — qui passe par la validation manuelle, par le verrou de ligne
      de l'exécution, par le grand livre et par l'audit déjà éprouvés. La
      clôture reste alors une pure transition d'état.
      Un solde NÉGATIF reçoit un message DISTINCT : une dette ne se clôture pas,
      elle se règle. Confondre les deux ferait croire au conseiller qu'un
      virement de solde suffit alors qu'il faut un versement.

   2. VIREMENTS EN COURS → REFUS.
      « En cours » n'est pas redéfini ici : c'est exactement le prédicat déjà
      utilisé pour refuser la suppression d'un bénéficiaire (routes/transfers.ts,
      `status: { in: ["PENDING", "BLOCKED"] }`) — COMPLETED, REJECTED et
      CANCELLED étant terminaux. Il est appliqué DANS LES DEUX SENS : un
      virement entrant non encore exécuté doit pouvoir arriver quelque part.

   3. QUI CLÔTURE : le titulaire DEMANDE, la banque DÉCIDE.
      Aucune route cliente de ce fichier ne change le moindre état de clôture.
      La demande pose une date et un motif, rien d'autre ; le titulaire peut la
      retirer tant que la banque n'a pas tranché. C'est la règle de tout le
      produit (inscription, virement, carte, bénéficiaire, pièce du dossier).

   4. APRÈS CLÔTURE : plus de connexion, plus de virement, cartes désactivées.
      · Connexion : User.status = CLOSED. lib/auth.ts requireClient et les deux
        portes de connexion testent déjà `status !== "ACTIVE"` — RIEN n'est
        affaibli, seuls les deux messages de refus ont été complétés pour que le
        titulaire lise « clôturé le … » et non « Compte inactif ».
      · Virement : Account.status = CLOSED, et routes/transfers.ts:709 et :1086
        testent déjà `status !== "ACTIVE"`. S'y ajoute un refus explicite du
        compte clos comme DESTINATAIRE d'un virement interne, qui n'existait pas
        (un crédit aurait remis de l'argent sur un compte clos).
      · Cartes et bénéficiaires : l'état est POSÉ (`ACTIVE` → `BLOCKED`), jamais
        basculé — appeler le toggle existant (POST /api/admin/cards/:id/
        toggle-block) réactiverait les cartes à un second passage. Rien n'est
        supprimé : une carte et un bénéficiaire sont des pièces d'historique.
        Les DEMANDES DE CARTE EN ATTENTE sont, elles, REFUSÉES (`PENDING` →
        `REJECTED`, motif de clôture recopié) dans la même transaction. Ce
        fichier a longtemps prétendu qu'elles « n'ouvraient rien » : c'était
        faux — un conseiller vidant sa file plus tard émettait un PAN complet et
        un CVV sur un compte clos. Le refus symétrique est aussi posé dans la
        route d'approbation (routes/admin.ts), pour la demande créée entre-temps.

   5. RÉCUPÉRER SES DOCUMENTS — la clôture est en DEUX ACTES, et c'est pour ça.
      Clore un COMPTE ne ferme pas l'espace : le titulaire reste ACTIVE, il
      continue de télécharger ses relevés et ses avis de virement, de lire ses
      pièces justificatives et d'emporter son export RGPD — pour un compte clos
      comme pour les autres, sans limite de durée. SEULE EXCEPTION :
      l'ATTESTATION D'IBAN d'un compte clos n'est plus délivrée
      (routes/documents.ts). Le relevé regarde le PASSÉ, l'attestation regarde
      l'AVENIR : c'est le document qu'on remet à un tiers pour être payé, et
      routes/transfers.ts refuse justement tout crédit vers ce compte. La
      délivrer reviendrait à faire écrire à la banque le contraire de ce qu'elle
      applique.
      Clore la RELATION est un SECOND acte administratif, distinct, qui exige que
      tous les comptes soient DÉJÀ clos : la fenêtre de récupération est donc
      structurellement garantie (deux décisions, dans cet ordre), et c'est
      l'administration qui choisit quand la refermer. La notification envoyée à
      la clôture d'un compte le dit au titulaire en toutes lettres — export RGPD
      nommément compris — et l'écran d'administration le rappelle avant la
      clôture de la relation.
      APRÈS la clôture de la relation, l'espace est fermé pour de bon. Le
      titulaire n'est pas pour autant sans recours : la banque édite désormais
      son relevé et son export depuis la fiche client (GET /api/admin/users/:id/
      export et GET /api/admin/accounts/:id/statement, routes/documents.ts, sous
      requireAdmin et journalisées). C'est ce qui rend vraie la phrase envoyée au
      titulaire — « ils peuvent vous être délivrés sur demande ».
      L'alternative — laisser un client clos se connecter en lecture seule —
      aurait exigé d'assouplir lib/auth.ts requireClient, c'est-à-dire le seul
      verrou qui fait qu'une suspension arrête vraiment un client. On ne
      l'élargit pas.

   PAS DE RÉOUVERTURE, ET C'EST ÉCRIT.
   Aucune route ne rouvre un compte ni une relation, exactement comme aucune ne
   dé-suspend un client aujourd'hui. Deux raisons : rouvrir ressusciterait un
   IBAN et des cartes que la banque a déclarés clos au dehors ; et la clôture est
   au bout d'un entonnoir étroit (motif écrit, solde nul, aucun virement en
   cours, tous les comptes clos d'abord) qu'on ne franchit pas par mégarde. Si
   une clôture erronée devait malgré tout être corrigée, RIEN N'A ÉTÉ DÉTRUIT :
   la correction est une remise à l'état antérieur en base, et le journal d'audit
   conserve qui a clos, quand et pourquoi.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Statuts d'un virement qui n'est pas terminé — le prédicat de transfers.ts. */
const VIREMENTS_EN_COURS = ["PENDING", "BLOCKED"] as const;

/** Motif écrit de la banque : même forme que reasonSchema de routes/admin.ts. */
const motifSchema = z.object({ reason: z.string().trim().min(1).max(280) });

/** Motif du titulaire : FACULTATIF — on ne force personne à se justifier. */
const demandeSchema = z.object({
  reason: z.string().trim().max(280).optional(),
});

const idSchema = z.string().uuid();

/** Somme lisible dans un message d'erreur, sans jamais toucher au montant. */
function solde(montant: Prisma.Decimal, devise: string): string {
  return `${montant.toString()} ${devise}`;
}

/**
 * Un blocage à la clôture : ce qui empêche, et ce qu'il faut faire.
 * Renvoyé au client comme à l'administration — les deux écrans affichent la
 * MÊME liste, calculée par le MÊME code, pour qu'un conseiller et un titulaire
 * ne lisent jamais deux vérités différentes.
 */
interface Blocage {
  code: "SOLDE_CREDITEUR" | "SOLDE_DEBITEUR" | "VIREMENTS_EN_COURS";
  compteId: string;
  numeroCompte: string;
  message: string;
}

/**
 * Diagnostic de clôture d'UN compte. LECTURE SEULE : aucune écriture nulle part.
 * Sert à la fois au refus (route de clôture), à l'écran d'administration et à
 * l'espace client — une seule source de vérité.
 */
async function blocagesDuCompte(account: {
  id: string;
  accountNumber: string;
  balance: Prisma.Decimal;
  currency: string;
}): Promise<Blocage[]> {
  const blocages: Blocage[] = [];

  if (account.balance.greaterThan(0)) {
    blocages.push({
      code: "SOLDE_CREDITEUR",
      compteId: account.id,
      numeroCompte: account.accountNumber,
      message:
        `Le compte ${account.accountNumber} présente encore un solde de ` +
        `${solde(account.balance, account.currency)}. Un compte ne se clôture pas avec de ` +
        `l'argent dessus : virez d'abord ce solde par la voie normale (virement depuis ` +
        `l'espace client, validé par la banque), puis reprenez la clôture. La clôture ` +
        `elle-même ne crée aucune écriture comptable.`,
    });
  } else if (account.balance.lessThan(0)) {
    blocages.push({
      code: "SOLDE_DEBITEUR",
      compteId: account.id,
      numeroCompte: account.accountNumber,
      message:
        `Le compte ${account.accountNumber} est débiteur de ` +
        `${solde(account.balance, account.currency)}. Une dette ne se clôture pas, elle se ` +
        `règle : le compte doit être ramené à zéro avant toute clôture.`,
    });
  }

  /* Les DEUX sens. Un virement entrant non encore exécuté doit pouvoir arriver
     quelque part : clore le compte qui l'attend le rendrait inexécutable. */
  const enCours = await prisma.transfer.findMany({
    where: {
      status: { in: [...VIREMENTS_EN_COURS] },
      OR: [{ fromAccountId: account.id }, { toAccountId: account.id }],
    },
    select: { id: true, fromAccountId: true },
    take: 20,
  });

  if (enCours.length > 0) {
    const references = enCours.map((t) => referenceVirement(t)).join(", ");
    blocages.push({
      code: "VIREMENTS_EN_COURS",
      compteId: account.id,
      numeroCompte: account.accountNumber,
      message:
        `${enCours.length} virement(s) en cours touchent le compte ${account.accountNumber} ` +
        `(${references}). Un virement doit être exécuté, rejeté ou annulé avant que le ` +
        `compte puisse être clôturé.`,
    });
  }

  return blocages;
}

/** Vue de clôture d'un compte, pour les deux écrans. */
async function vueCompte(account: {
  id: string;
  accountNumber: string;
  balance: Prisma.Decimal;
  currency: string;
  status: string;
  closedAt: Date | null;
  closureReason: string | null;
}) {
  const dejaClos = account.status === "CLOSED";
  const blocages = dejaClos ? [] : await blocagesDuCompte(account);
  return {
    id: account.id,
    accountNumber: account.accountNumber,
    currency: account.currency,
    balance: account.balance,
    status: account.status,
    closedAt: account.closedAt,
    closureReason: account.closureReason,
    cloturable: !dejaClos && blocages.length === 0,
    blocages,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   CÔTÉ CLIENT — une DEMANDE, et rien d'autre
   ═══════════════════════════════════════════════════════════════════════════ */

async function clientClosureRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * État de la demande + diagnostic de ses comptes.
   *
   * Le titulaire voit CE QUI BLOQUE avant de demander : un solde à virer, un
   * virement à laisser finir. Sans cela, il demanderait, la banque refuserait,
   * et personne ne saurait dire pourquoi. C'est le même calcul que celui du
   * back-office — une seule source de vérité.
   */
  app.get("/api/client/closure", async (request) => {
    const user = await prisma.user.findUnique({
      where: { id: request.auth!.sub },
      select: {
        status: true,
        closureRequestedAt: true,
        closureRequestNote: true,
        closedAt: true,
        closureReason: true,
      },
    });

    const accounts = await prisma.account.findMany({
      where: { userId: request.auth!.sub },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        accountNumber: true,
        balance: true,
        currency: true,
        status: true,
        closedAt: true,
        closureReason: true,
      },
    });

    const comptes = await Promise.all(accounts.map(vueCompte));
    return {
      statut: user?.status ?? null,
      demandeeLe: user?.closureRequestedAt ?? null,
      motifDemande: user?.closureRequestNote ?? null,
      closLe: user?.closedAt ?? null,
      motifCloture: user?.closureReason ?? null,
      comptes,
      // Tous les blocages, à plat : ce que le front affiche en tête de carte.
      blocages: comptes.flatMap((c) => c.blocages),
    };
  });

  /**
   * DEMANDE de clôture. NE CHANGE AUCUN ÉTAT DE CLÔTURE : ni le titulaire, ni
   * ses comptes, ni ses cartes, ni un centime. Elle pose une date et un motif,
   * et prévient la banque. C'est un produit à validation manuelle : le client
   * demande, la banque décide.
   */
  app.post("/api/client/closure/request", async (request, reply) => {
    const parsed = demandeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await prisma.user.findUnique({
      where: { id: request.auth!.sub },
      select: { id: true, firstName: true, lastName: true, email: true, closureRequestedAt: true },
    });
    if (!user) return reply.code(404).send({ error: "Dossier introuvable" });

    if (user.closureRequestedAt) {
      return reply.code(409).send({
        error:
          `Une demande de clôture est déjà en cours d'examen, déposée le ` +
          `${user.closureRequestedAt.toLocaleDateString("fr-FR")}. Vous pouvez la retirer ` +
          `si vous avez changé d'avis.`,
      });
    }

    const now = new Date();
    await prisma.user.update({
      where: { id: user.id },
      data: { closureRequestedAt: now, closureRequestNote: parsed.data.reason ?? null },
    });

    /* Journal : acteur SYSTEM (le titulaire agit pour lui-même), entité User.
       Même motif que routes/profile.ts : logAdminAction est réservé aux
       administrateurs, dont l'actorId pointe sur AdminUser. */
    await prisma.auditLog
      .create({
        data: {
          actorType: "SYSTEM",
          action: "CLIENT_CLOSURE_REQUESTED",
          entityType: "User",
          entityId: user.id,
          meta: { motifFourni: Boolean(parsed.data.reason) },
        },
      })
      .catch((err) => app.log.error({ err }, "Journal de la demande de clôture impossible"));

    /* Alerte à l'exploitant, jamais attendue : la demande est déjà écrite. */
    notifierTelegram("securite", "Demande de clôture de compte", async () => [
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Motif", valeur: parsed.data.reason ?? "non précisé" },
      "À traiter dans Admin → fiche client. Aucun état n'a changé : le client a seulement demandé.",
    ]);

    return reply.send({
      demandeeLe: now,
      message:
        "Votre demande de clôture a été transmise à la banque. Rien n'est encore fermé : " +
        "vos comptes, vos cartes et votre accès restent inchangés tant qu'un conseiller n'a " +
        "pas examiné votre demande. Vous pouvez la retirer à tout moment.",
    });
  });

  /** Le titulaire RETIRE sa demande, tant que la banque n'a pas tranché. */
  app.delete("/api/client/closure/request", async (request, reply) => {
    const user = await prisma.user.findUnique({
      where: { id: request.auth!.sub },
      select: { id: true, closureRequestedAt: true },
    });
    if (!user) return reply.code(404).send({ error: "Dossier introuvable" });
    if (!user.closureRequestedAt) {
      return reply.code(409).send({ error: "Vous n'avez aucune demande de clôture en cours." });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { closureRequestedAt: null, closureRequestNote: null },
    });
    await prisma.auditLog
      .create({
        data: {
          actorType: "SYSTEM",
          action: "CLIENT_CLOSURE_REQUEST_WITHDRAWN",
          entityType: "User",
          entityId: user.id,
        },
      })
      .catch((err) => app.log.error({ err }, "Journal du retrait de demande impossible"));

    return reply.send({ message: "Votre demande de clôture a été retirée." });
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
   CÔTÉ BANQUE — la décision
   ═══════════════════════════════════════════════════════════════════════════ */

async function adminClosureRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /** Dossier de clôture d'un titulaire : état, demande, et diagnostic par compte. */
  app.get("/api/admin/users/:id/closure", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        closureRequestedAt: true,
        closureRequestNote: true,
        closedAt: true,
        closureReason: true,
        closedByAdminId: true,
      },
    });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    const accounts = await prisma.account.findMany({
      where: { userId: id },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        accountNumber: true,
        balance: true,
        currency: true,
        status: true,
        closedAt: true,
        closureReason: true,
      },
    });

    const comptes = await Promise.all(accounts.map(vueCompte));
    const comptesOuverts = comptes.filter((c) => c.status !== "CLOSED");

    return {
      statut: user.status,
      demandeeLe: user.closureRequestedAt,
      motifDemande: user.closureRequestNote,
      closLe: user.closedAt,
      motifCloture: user.closureReason,
      comptes,
      /* La relation ne se clôt que quand tous les comptes le sont : c'est cette
         règle qui garantit qu'on est passé par la vérification du solde et des
         virements en cours, et qui laisse au titulaire le temps de récupérer
         ses documents avant que son accès ne se ferme. */
      relationCloturable:
        (user.status === "ACTIVE" || user.status === "SUSPENDED") && comptesOuverts.length === 0,
      comptesOuverts: comptesOuverts.map((c) => c.accountNumber),
    };
  });

  /**
   * CLÔTURE D'UN COMPTE. Motif écrit obligatoire.
   *
   * N'écrit RIEN au grand livre. Ne supprime rien. Ne touche pas au titulaire :
   * son accès reste ouvert, et c'est délibéré — c'est sa fenêtre pour récupérer
   * relevés, attestations et avis de virement.
   */
  app.post("/api/admin/accounts/:id/close", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Compte introuvable" });
    }
    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Un motif écrit est obligatoire pour clôturer un compte (280 caractères maximum).",
      });
    }

    const account = await prisma.account.findUnique({
      where: { id },
      select: {
        id: true,
        accountNumber: true,
        balance: true,
        currency: true,
        status: true,
        closedAt: true,
        closureReason: true,
        userId: true,
        user: { select: { firstName: true, lastName: true, email: true } },
      },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    if (account.status === "CLOSED") {
      return reply.code(409).send({
        error: account.closedAt
          ? `Ce compte est déjà clôturé depuis le ${account.closedAt.toLocaleDateString("fr-FR")}.`
          : "Ce compte est déjà clôturé.",
      });
    }

    const blocages = await blocagesDuCompte(account);
    const premier = blocages[0];
    if (premier) {
      // Le premier blocage sert de message principal ; la liste complète part
      // avec, pour que l'écran puisse tout afficher d'un coup.
      return reply.code(409).send({ error: premier.message, blocages });
    }

    /* REVENDICATION ATOMIQUE, sur le modèle des virements (routes/transfers.ts).
       Entre la lecture ci-dessus et l'écriture, un virement a pu être exécuté et
       remettre de l'argent sur le compte. La condition `balance: 0` et le statut
       attendu font que la clôture ne prend que si l'état lu est encore vrai —
       sinon aucune ligne n'est touchée et on renvoie un refus. */
    const now = new Date();
    let cartesBloquees = 0;
    let cartesRefusees = 0;
    const pris = await prisma.$transaction(async (tx) => {
      const claim = await tx.account.updateMany({
        where: { id, status: { not: "CLOSED" }, balance: 0 },
        data: {
          status: "CLOSED",
          closedAt: now,
          closureReason: parsed.data.reason,
          closedByAdminId: request.auth!.sub,
        },
      });
      if (claim.count === 0) return false;

      /* Les cartes du compte : l'état est POSÉ, jamais basculé. Appeler le
         toggle existant les réactiverait à un second passage. Aucune carte
         n'est supprimée : c'est une pièce d'historique.

         NOT_ACTIVATED EST TRAITÉE COMME ACTIVE, PAS COMME UNE DEMANDE.
         Une carte « non activée » est ÉMISE : elle porte un numéro et un CVV
         chiffrés, et un simple POST /api/admin/cards/:id/activate suffirait à
         la mettre en service. Laissée telle quelle sur un compte clos, elle
         serait la seule carte du dossier à pouvoir redevenir active. Elle est
         donc BLOQUÉE avec les cartes actives — et non REJETÉE avec les
         demandes dormantes, qui n'ont, elles, jamais rien reçu. */
      const cartes = await tx.card.updateMany({
        where: { accountId: id, status: { in: ["ACTIVE", "NOT_ACTIVATED"] } },
        data: { status: "BLOCKED" },
      });
      cartesBloquees = cartes.count;

      /* LES DEMANDES DORMANTES SONT CLOSES, ELLES AUSSI.
         Ce fichier a longtemps écrit que les cartes PENDING « n'ouvrent rien ».
         C'était faux : la file des cartes est à validation manuelle, et un
         conseiller qui la vidait plus tard émettait un PAN complet et un CVV
         sur ce compte clos (POST /api/admin/cards/:id/approve). Une demande en
         attente sur un compte fermé n'a plus d'objet : elle est REFUSÉE, dans
         la MÊME transaction que le blocage des cartes actives, avec le motif de
         clôture pour que le titulaire lise pourquoi. Rien n'est supprimé — le
         statut REJECTED est terminal et la demande reste au dossier. */
      const dormantes = await tx.card.updateMany({
        where: { accountId: id, status: "PENDING" },
        data: {
          status: "REJECTED",
          decidedAt: now,
          decidedById: request.auth!.sub,
          decisionNote: `Compte clôturé le ${now.toLocaleDateString("fr-FR")}. Motif : ${parsed.data.reason}`,
        },
      });
      cartesRefusees = dormantes.count;
      return true;
    });

    if (!pris) {
      return reply.code(409).send({
        error:
          "L'état du compte a changé entre-temps (un virement vient d'être exécuté, ou le " +
          "compte vient d'être clôturé ailleurs). Rien n'a été modifié : rechargez la fiche.",
      });
    }

    await logAdminAction(request.auth!.sub, "CLOSE_ACCOUNT", "Account", id, {
      reason: parsed.data.reason,
      numeroCompte: account.accountNumber,
      devise: account.currency,
      soldeALaCloture: account.balance.toString(),
      cartesBloquees,
      cartesRefusees,
      clientId: account.userId,
    });

    /* Le titulaire est prévenu DANS SON ESPACE, qui reste ouvert : c'est le
       moment où il peut encore éditer ses relevés et emporter son export de
       données, et le message le lui dit explicitement.

       ⚠️ CE TEXTE N'INVITE PLUS À ÉDITER UNE ATTESTATION D'IBAN. L'attestation
       est le document tourné vers l'AVENIR — celui qu'on remet à un tiers pour
       être payé — et routes/documents.ts la refuse désormais sur un compte
       clos, puisque routes/transfers.ts refuse tout crédit vers ce compte. Le
       relevé, document d'HISTORIQUE, reste éditable ; l'export RGPD est nommé
       ici parce que c'est la SEULE copie lisible par machine du dossier et
       qu'il devient inatteignable dès la clôture de la relation. */
    await notify(
      account.userId,
      "SECURITY",
      `Votre compte ${account.accountNumber} est clôturé`,
      `Votre compte ${account.accountNumber} (${account.currency}) a été clôturé le ` +
        `${now.toLocaleDateString("fr-FR")}. Motif : ${parsed.data.reason}. ` +
        `Plus aucun virement n'est possible depuis ou vers ce compte, et les cartes qui y ` +
        `étaient rattachées sont désactivées. Aucune opération n'a été effacée : votre ` +
        `historique reste consultable. Éditez dès maintenant les relevés dont vous pourriez ` +
        `avoir besoin plus tard, depuis votre tableau de bord, et téléchargez votre export de ` +
        `données personnelles (rubrique « Mes données personnelles » de votre profil). ` +
        `L'attestation d'IBAN, elle, n'est plus délivrée pour ce compte : ses coordonnées ne ` +
        `peuvent plus recevoir de paiement.`,
      "/app/dashboard.html"
    );

    notifierTelegram("securite", "Compte CLÔTURÉ", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${account.user.firstName} ${account.user.lastName}` },
      { label: "Numéro de compte", valeur: compteMasque(account.accountNumber) },
      { label: "Solde à la clôture", valeur: montantLisible(0, account.currency) },
      { label: "Cartes désactivées", valeur: cartesBloquees },
      { label: "Demandes de carte refusées", valeur: cartesRefusees },
      { label: "Motif", valeur: parsed.data.reason },
      "Aucune écriture comptable n'a été créée : le grand livre est intact.",
    ]);

    return reply.send({
      status: "CLOSED",
      closedAt: now,
      cartesBloquees,
      cartesRefusees,
      message:
        `Compte ${account.accountNumber} clôturé. ${cartesBloquees} carte(s) désactivée(s), ` +
        `${cartesRefusees} demande(s) de carte en attente refusée(s). ` +
        `Aucune écriture comptable n'a été créée ni supprimée. Le titulaire conserve l'accès ` +
        `à son espace : c'est sa fenêtre pour éditer ses relevés et emporter son export de ` +
        `données avant la clôture de la relation.`,
    });
  });

  /**
   * CLÔTURE DE LA RELATION. Motif écrit obligatoire.
   *
   * Second acte, volontairement séparé du premier : il exige que TOUS les
   * comptes soient déjà clos. C'est cette exigence qui garantit qu'on est passé
   * par le contrôle du solde et des virements en cours — la relation ne peut pas
   * être fermée « par-dessus » un compte encore approvisionné — et qui laisse
   * une fenêtre de récupération des documents entre les deux décisions.
   */
  app.post("/api/admin/users/:id/close", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }
    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error:
          "Un motif écrit est obligatoire pour clôturer la relation (280 caractères maximum).",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        status: true,
        closedAt: true,
      },
    });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.status === "CLOSED") {
      return reply.code(409).send({
        error: user.closedAt
          ? `Cette relation est déjà clôturée depuis le ${user.closedAt.toLocaleDateString("fr-FR")}.`
          : "Cette relation est déjà clôturée.",
      });
    }
    if (user.status === "PENDING") {
      return reply.code(409).send({
        error:
          "Ce dossier est encore en attente de validation : il se REFUSE (bouton « Rejeter »), " +
          "il ne se clôture pas. Aucune relation n'a encore été nouée.",
      });
    }
    if (user.status === "REJECTED") {
      return reply.code(409).send({
        error: "Ce dossier a été refusé à l'ouverture : il n'y a pas de relation à clôturer.",
      });
    }

    /* Tous les comptes doivent être clos. On nomme ceux qui ne le sont pas :
       un refus qui ne dit pas quoi faire fait perdre un quart d'heure. */
    const ouverts = await prisma.account.findMany({
      where: { userId: id, status: { not: "CLOSED" } },
      select: { accountNumber: true },
      orderBy: { createdAt: "asc" },
    });
    if (ouverts.length > 0) {
      return reply.code(409).send({
        error:
          `Clôturez d'abord ${ouverts.length === 1 ? "le compte" : "les comptes"} ` +
          `${ouverts.map((a) => a.accountNumber).join(", ")}. C'est cette étape qui vérifie le ` +
          `solde et les virements en cours ; c'est aussi elle qui laisse au titulaire le temps ` +
          `d'éditer ses relevés, puisque la clôture de la relation lui ferme l'accès à son espace.`,
        comptesOuverts: ouverts.map((a) => a.accountNumber),
      });
    }

    const comptes = await prisma.account.findMany({
      where: { userId: id },
      select: { id: true },
    });
    const comptesIds = comptes.map((c) => c.id);

    const now = new Date();
    let cartesBloquees = 0;
    let cartesRefusees = 0;
    let beneficiairesBloques = 0;

    const pris = await prisma.$transaction(async (tx) => {
      /* Revendication atomique : le statut lu doit encore être le bon. */
      const claim = await tx.user.updateMany({
        where: { id, status: { in: ["ACTIVE", "SUSPENDED"] } },
        data: {
          status: "CLOSED",
          closedAt: now,
          closureReason: parsed.data.reason,
          closedByAdminId: request.auth!.sub,
          /* Les sessions ouvertes tombent immédiatement. requireClient refuse
             déjà tout ce qui n'est pas ACTIVE ; l'incrément est le second
             verrou, celui qui ne dépend pas de la lecture du statut. */
          tokenVersion: { increment: 1 },
        },
      });
      if (claim.count === 0) return false;

      /* Cartes restantes : POSÉES à BLOCKED, jamais basculées. Les cartes des
         comptes déjà clos le sont depuis la clôture de leur compte.

         ⚠️ CORRECTION : ce commentaire affirmait qu'une carte PENDING « n'ouvre
         rien ». C'était FAUX — POST /api/admin/cards/:id/approve l'émettait
         après coup, avec PAN complet et CVV. Les demandes en attente sont donc
         REFUSÉES ici comme à la clôture d'un compte. Une carte REJECTED n'est
         pas touchée : son statut est déjà terminal. Rien n'est supprimé.

         Les cartes NOT_ACTIVATED sont BLOQUÉES avec les actives, pour la même
         raison qu'à la clôture d'un compte : elles sont ÉMISES (numéro et CVV
         chiffrés en base) et une seule route les remettrait en service. */
      if (comptesIds.length > 0) {
        const cartes = await tx.card.updateMany({
          where: { accountId: { in: comptesIds }, status: { in: ["ACTIVE", "NOT_ACTIVATED"] } },
          data: { status: "BLOCKED" },
        });
        cartesBloquees = cartes.count;

        const dormantes = await tx.card.updateMany({
          where: { accountId: { in: comptesIds }, status: "PENDING" },
          data: {
            status: "REJECTED",
            decidedAt: now,
            decidedById: request.auth!.sub,
            decisionNote: `Relation clôturée le ${now.toLocaleDateString("fr-FR")}. Motif : ${parsed.data.reason}`,
          },
        });
        cartesRefusees = dormantes.count;
      }

      /* Carnet de bénéficiaires : bloqué, jamais supprimé. isBeneficiaryUsable
         (routes/transfers.ts) les rend alors inutilisables même par un chemin
         résiduel. */
      const benefs = await tx.beneficiary.updateMany({
        where: { userId: id, status: { not: "BLOCKED" } },
        data: { status: "BLOCKED" },
      });
      beneficiairesBloques = benefs.count;

      return true;
    });

    if (!pris) {
      return reply.code(409).send({
        error:
          "L'état du dossier a changé entre-temps. Rien n'a été modifié : rechargez la fiche.",
      });
    }

    await logAdminAction(request.auth!.sub, "CLOSE_USER", "User", id, {
      reason: parsed.data.reason,
      statutAvant: user.status,
      comptesClos: comptesIds.length,
      cartesBloquees,
      cartesRefusees,
      beneficiairesBloques,
    });

    /* Notification écrite bien que l'espace soit désormais fermé : elle fait
       partie du dossier conservé, et resterait lisible si la banque devait un
       jour reconstituer ce qui a été dit au titulaire. Le canal qui l'atteint
       réellement, lui, est le message de refus de connexion (routes/auth.ts). */
    await notify(
      id,
      "SECURITY",
      "Votre relation bancaire est clôturée",
      `Votre relation bancaire a été clôturée le ${now.toLocaleDateString("fr-FR")}. ` +
        `Motif : ${parsed.data.reason}. L'accès à votre espace client est fermé. ` +
        `Rien n'a été effacé : vos relevés, vos opérations et les pièces de votre dossier ` +
        `sont conservés par la banque et peuvent vous être délivrés sur demande.`,
      "/app/login.html"
    );

    notifierTelegram("securite", "Relation bancaire CLÔTURÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Statut avant", valeur: user.status },
      { label: "Comptes clos", valeur: comptesIds.length },
      { label: "Cartes désactivées", valeur: cartesBloquees },
      { label: "Demandes de carte refusées", valeur: cartesRefusees },
      { label: "Bénéficiaires bloqués", valeur: beneficiairesBloques },
      { label: "Motif", valeur: parsed.data.reason },
      "Il ne peut plus se connecter. Aucune donnée n'a été effacée, aucune écriture comptable touchée.",
    ]);

    return reply.send({
      status: "CLOSED",
      closedAt: now,
      cartesBloquees,
      cartesRefusees,
      beneficiairesBloques,
      message:
        `Relation clôturée. Le titulaire ne peut plus se connecter ; ses cartes et son carnet ` +
        `de bénéficiaires sont bloqués. Rien n'a été supprimé et aucune écriture comptable ` +
        `n'a été touchée : le dossier reste consultable depuis le back-office. Ses relevés et ` +
        `son export de données restent délivrables depuis la fiche client (« Documents du ` +
        `titulaire clos »).`,
    });
  });

  /**
   * REFUS d'une demande de clôture. Le pendant indispensable de la décision :
   * sans lui, une demande refusée resterait affichée « en cours d'examen » pour
   * toujours, côté client comme côté banque.
   */
  app.post("/api/admin/users/:id/closure-request/decline", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }
    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Un motif écrit est obligatoire pour refuser une demande de clôture.",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: { id: true, firstName: true, lastName: true, closureRequestedAt: true },
    });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (!user.closureRequestedAt) {
      return reply.code(409).send({ error: "Ce client n'a aucune demande de clôture en cours." });
    }

    await prisma.user.update({
      where: { id },
      data: { closureRequestedAt: null, closureRequestNote: null },
    });
    await logAdminAction(request.auth!.sub, "DECLINE_CLOSURE_REQUEST", "User", id, {
      reason: parsed.data.reason,
      demandeeLe: user.closureRequestedAt.toISOString(),
    });
    await notify(
      id,
      "SECURITY",
      "Votre demande de clôture n'a pas été retenue",
      `Votre demande de clôture du ${user.closureRequestedAt.toLocaleDateString("fr-FR")} n'a ` +
        `pas été retenue. Motif : ${parsed.data.reason}. Vos comptes, vos cartes et votre accès ` +
        `restent inchangés. Vous pouvez en parler à votre conseiller depuis la messagerie.`,
      "/app/messages.html"
    );

    return reply.send({ message: "Demande de clôture refusée, le client en est informé." });
  });
}

export async function closureRoutes(app: FastifyInstance) {
  /* Deux plugins séparés : chacun pose SON crochet d'authentification dans son
     propre contexte Fastify. Mélanger les deux dans une seule portée ferait
     passer les routes clientes sous requireAdmin, ou l'inverse. */
  await app.register(clientClosureRoutes);
  await app.register(adminClosureRoutes);
}
