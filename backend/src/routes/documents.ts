import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { banqueDuClient, nomDeMarque } from "../lib/banques.js";
import { notify } from "../lib/notifications.js";
import { logAdminAction } from "../lib/audit.js";
import { composerExportClient } from "../lib/exportDonnees.js";
import {
  genererReleve,
  genererAttestationIban,
  genererAvisVirement,
  identiteAvis,
  type MarqueBanque,
} from "../lib/pdf.js";
import { formatCustomerNumber, referenceVirement } from "../lib/identifiers.js";
import { langueDuClient } from "../lib/langues.js";

/**
 * Documents PDF remis au client : relevé de compte, attestation d'IBAN et avis
 * de virement.
 *
 * Deux règles gouvernent ce fichier :
 *  1. Un PDF ne sort QUE par une route authentifiée, et le compte est retrouvé
 *     à partir de request.auth.sub — jamais à partir d'un identifiant de client
 *     fourni dans la requête. Le compte d'autrui est donc indiscernable d'un
 *     compte inexistant : 404 dans les deux cas.
 *  2. Chaque édition de document donne lieu à une notification (point 6 du
 *     cahier des charges) : le client garde la trace de ce que la banque a émis
 *     en son nom, ce qui rend visible un téléchargement qu'il n'aurait pas fait.
 */

/** Jour ISO (YYYY-MM-DD) tel que saisi dans un <input type="date">. */
const jourIso = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date attendue au format AAAA-MM-JJ")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`)), "Date invalide");

const periodeSchema = z.object({
  from: jourIso.optional(),
  to: jourIso.optional(),
});

const idSchema = z.string().uuid();

/** Début du jour indiqué, en heure UTC (les dates de la base sont stockées en UTC). */
function debutDeJour(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

/** Fin du jour indiqué, incluse : une opération du jour « to » figure au relevé. */
function finDeJour(iso: string): Date {
  return new Date(`${iso}T23:59:59.999Z`);
}

/** Fenêtre par défaut : les 3 derniers mois jusqu'à aujourd'hui. */
function periodeParDefaut(): { du: Date; au: Date } {
  const au = new Date();
  const du = new Date(au);
  du.setMonth(du.getMonth() - 3);
  du.setHours(0, 0, 0, 0);
  return { du, au };
}

/** Identité de la banque DU TITULAIRE, telle qu'elle apparaît sur ses documents. */
async function marqueBanque(userId: string): Promise<MarqueBanque> {
  const [s, banque] = await Promise.all([getSiteSetting(), banqueDuClient(userId)]);
  const principale: MarqueBanque = {
    nom: `${s.brandPrefix}${s.brandSuffix}`,
    logoPath: s.logoUrl,
    contactEmail: s.contactEmail,
    contactPhone: s.contactPhone,
    contactAddress: s.contactAddress,
    // Réglages d'affichage du logo. lib/pdf.ts retombe seul sur le repli TEXTE
    // quand le logo est coupé, absent ou illisible.
    pdfLogoEnabled: s.pdfLogoEnabled,
    logoDisplayMode: s.logoDisplayMode === "logo_seul" ? "logo_seul" : "logo_et_nom",
  };
  if (!banque) return principale;
  /* Les coordonnées de la banque principale ne sont pas les siennes. */
  return {
    ...principale,
    nom: nomDeMarque(banque).full,
    logoPath: banque.logoUrl,
    contactEmail: null,
    contactPhone: null,
    contactAddress: null,
    logoDisplayMode: "logo_et_nom",
  };
}

/**
 * BIC / SWIFT à imprimer sur l'attestation d'IBAN, ou null.
 *
 * Renvoie null tant qu'aucun code n'est enregistré : le rendu PDF n'écrit alors
 * aucune ligne BIC. On n'invente jamais ce code — un BIC faux sur une
 * attestation ferait rejeter le virement par la banque du donneur d'ordre.
 */
async function bicBanque(): Promise<string | null> {
  const s = await getSiteSetting();
  const bic = (s.bic || "").trim().toUpperCase();
  return bic === "" ? null : bic;
}

/** Nom de fichier sûr : pas de séparateur, pas d'accent, pas de guillemet. */
function nomFichier(base: string): string {
  return base.replace(/[^A-Za-z0-9._-]/g, "-");
}

function moisIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export async function documentRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * Relevé de compte PDF. Période par défaut : les 3 derniers mois.
   * ?from=AAAA-MM-JJ&to=AAAA-MM-JJ pour choisir une autre fenêtre.
   */
  app.get("/api/client/accounts/:id/statement", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Compte introuvable" });
    }

    const parsed = periodeSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const defaut = periodeParDefaut();
    const du = parsed.data.from ? debutDeJour(parsed.data.from) : defaut.du;
    const au = parsed.data.to ? finDeJour(parsed.data.to) : defaut.au;
    if (du > au) {
      return reply.code(400).send({ error: "La date de début doit précéder la date de fin." });
    }

    // Propriété vérifiée par le couple (id du compte, id du porteur du jeton).
    const account = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      // Le numéro client figure sur les documents édités : c'est, avec le profil,
      // le seul endroit où un titulaire qui ne l'a pas noté à l'inscription peut
      // le relire (aucun SMTP n'est branché sur cette banque).
      include: {
        user: { select: { firstName: true, lastName: true, email: true, customerNumber: true } },
      },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    const ecritures = await prisma.ledgerEntry.findMany({
      where: { accountId: account.id, createdAt: { gte: du, lte: au } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true, type: true, amount: true, balanceAfter: true, note: true },
    });

    const marque = await marqueBanque(request.auth!.sub);
    const titulaire = {
      nom: `${account.user.firstName} ${account.user.lastName}`,
      email: account.user.email,
      numeroClient: formatCustomerNumber(account.user.customerNumber),
    };

    const pdf = await genererReleve({
      langue: await langueDuClient(request.auth!.sub),
      marque,
      titulaire,
      compte: {
        accountNumber: account.accountNumber,
        iban: account.iban,
        type: account.type,
        currency: account.currency,
        balance: account.balance,
      },
      periode: { du, au },
      ecritures,
    });

    const fichier = nomFichier(`releve-${account.accountNumber}-${moisIso(au)}.pdf`);

    // Notifiée AVANT l'envoi : une fois le flux binaire parti, plus rien ne
    // garantit qu'un travail asynchrone restant s'exécute. Le PDF est déjà
    // produit ici — le document est donc bien émis.
    await notify(
      request.auth!.sub,
      "DOCUMENT_DOWNLOADED",
      "Relevé de compte édité",
      `Un relevé du compte ${account.accountNumber} a été édité pour la période du ` +
        `${du.toLocaleDateString("fr-FR")} au ${au.toLocaleDateString("fr-FR")}. ` +
        `Si vous n'êtes pas à l'origine de cette demande, contactez votre conseiller.`,
      // /app/documents.html n'existe pas : le panneau « Mes documents »
      // (relevé + attestation d'IBAN) est sur le tableau de bord.
      "/app/dashboard.html"
    );

    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `attachment; filename="${fichier}"`)
      .header("Content-Length", String(pdf.length))
      .header("Cache-Control", "no-store")
      .send(pdf);
  });

  /** Attestation d'IBAN PDF (équivalent RIB), logo de la banque en filigrane. */
  app.get("/api/client/accounts/:id/iban-certificate", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Compte introuvable" });
    }

    const account = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      // Le numéro client figure sur les documents édités : c'est, avec le profil,
      // le seul endroit où un titulaire qui ne l'a pas noté à l'inscription peut
      // le relire (aucun SMTP n'est branché sur cette banque).
      include: {
        user: { select: { firstName: true, lastName: true, email: true, customerNumber: true } },
      },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    /* PAS D'ATTESTATION SUR UN COMPTE CLÔTURÉ.
       C'est la seule exception à la règle « le titulaire garde ses documents »
       de routes/closure.ts, et elle se justifie par la NATURE du document.
       Le relevé regarde le PASSÉ : il reste éditable des années après, et il
       l'est ici même, quelques lignes plus haut. L'attestation d'IBAN regarde
       l'AVENIR — c'est le papier qu'on remet à un employeur ou à un organisme
       POUR ÊTRE PAYÉ — et son texte affirme que le compte « est ouvert dans nos
       livres ». Or routes/transfers.ts refuse déjà tout crédit vers un compte
       clos : la banque écrirait donc, sur un document officiel destiné à un
       tiers, l'exact contraire de ce qu'elle applique. Le tiers paierait, le
       virement serait rejeté, et le titulaire perdrait des jours.
       Le message DIT la clôture et sa date : un refus muet enverrait le
       titulaire chercher une panne qui n'existe pas. */
    if (account.status === "CLOSED") {
      const quand = account.closedAt
        ? ` depuis le ${account.closedAt.toLocaleDateString("fr-FR")}`
        : "";
      return reply.code(409).send({
        error:
          `Le compte ${account.accountNumber} est clôturé${quand} : ses coordonnées ne peuvent ` +
          `plus servir à recevoir un paiement, l'attestation d'IBAN n'est donc plus délivrée. ` +
          `Son relevé, lui, reste éditable : c'est le document qui retrace vos opérations. ` +
          `Si un tiers vous demande des coordonnées bancaires, communiquez-lui celles d'un ` +
          `compte ouvert.`,
      });
    }

    if (!account.iban) {
      return reply.code(409).send({
        error:
          "Ce compte n'a pas encore d'IBAN : l'attestation ne peut donc pas être éditée. " +
          "Votre conseiller attribuera l'IBAN, vous serez notifié dès qu'il sera disponible.",
      });
    }

    const marque = await marqueBanque(request.auth!.sub);

    const pdf = await genererAttestationIban({
      langue: await langueDuClient(request.auth!.sub),
      marque,
      /**
       * PAS de numéro client ici, à la différence du relevé.
       *
       * L'attestation d'IBAN est le document que le titulaire REMET À UN TIERS
       * (employeur, organisme, fournisseur) pour être payé. Y imprimer son
       * identifiant de connexion le distribuerait à des gens qui n'ont aucune
       * raison de le connaître, alors que le relevé — document personnel — et le
       * profil de l'espace client suffisent à le lui rappeler.
       */
      titulaire: {
        nom: `${account.user.firstName} ${account.user.lastName}`,
        email: account.user.email,
      },
      compte: {
        accountNumber: account.accountNumber,
        iban: account.iban,
        currency: account.currency,
        type: account.type,
      },
      // BIC saisi par l'administrateur, ou null s'il n'a rien renseigné : on ne
      // l'invente pas. Un BIC faux sur une attestation ferait rejeter un
      // virement par la banque du donneur d'ordre.
      bic: await bicBanque(),
    });

    const fichier = nomFichier(`attestation-iban-${account.accountNumber}.pdf`);

    await notify(
      request.auth!.sub,
      "DOCUMENT_DOWNLOADED",
      "Attestation d'IBAN éditée",
      `Une attestation d'IBAN du compte ${account.accountNumber} a été éditée. ` +
        `Si vous n'êtes pas à l'origine de cette demande, contactez votre conseiller.`,
      // /app/documents.html n'existe pas : le panneau « Mes documents »
      // (relevé + attestation d'IBAN) est sur le tableau de bord.
      "/app/dashboard.html"
    );

    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `attachment; filename="${fichier}"`)
      .header("Content-Length", String(pdf.length))
      .header("Cache-Control", "no-store")
      .send(pdf);
  });
  /* ═══════════════════════════════════════════════════════════════════════
     AVIS DE VIREMENT

     Téléchargeable à TOUT statut — la justification complète est écrite dans
     lib/pdf.ts, au-dessus de identiteAvis(). En résumé : ce n'est pas le
     téléchargement qui est dangereux, c'est le TITRE. Un ordre en attente
     produit un « accusé de réception », un ordre refusé un « avis de
     non-exécution » ; seul un virement réellement exécuté produit un document
     intitulé « avis de virement ». Aucun refus métier n'est donc opposé ici —
     à la différence de l'attestation d'IBAN, qui répond 409 sans IBAN.

     PROPRIÉTÉ : elle se vérifie sur le VIREMENT, et uniquement du côté de
     l'ÉMETTEUR. Le destinataire d'un virement interne n'obtient PAS l'avis du
     donneur d'ordre : il y lirait le motif que l'émetteur a écrit, le message
     du conseiller et l'IBAN du compte débité — tout ce que incomingTransferView
     (routes/transfers.ts) lui cache déjà dans l'espace client.
     ═══════════════════════════════════════════════════════════════════════ */
  app.get("/api/client/transfers/:id/notice", async (request, reply) => {
    const { id } = request.params as { id: string };
    // Comme les deux routes voisines : un identifiant mal formé donne 404 et
    // non 400, pour qu'une sonde ne puisse rien distinguer.
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Virement introuvable" });
    }

    const transfer = await prisma.transfer.findUnique({
      where: { id },
      include: {
        fromAccount: {
          select: {
            userId: true,
            accountNumber: true,
            iban: true,
            user: {
              select: { firstName: true, lastName: true, email: true },
            },
          },
        },
        toAccount: { select: { accountNumber: true } },
        beneficiary: { select: { bankName: true } },
      },
    });

    /* Absent, ou appartenant à autrui : la MÊME réponse. On part du porteur du
       jeton (request.auth.sub) et jamais d'un identifiant de client reçu. */
    if (!transfer || transfer.fromAccount?.userId !== request.auth!.sub) {
      return reply.code(404).send({ error: "Virement introuvable" });
    }

    /* Solde du compte débité juste après l'opération. LECTURE seule du grand
       livre : aucune écriture n'est créée, modifiée ni supprimée ici. On ne le
       cherche que sur un virement exécuté — avant, il n'y a rien à lire. */
    let soldeApres: string | null = null;
    if (transfer.status === "COMPLETED" && transfer.fromAccountId) {
      const debit = await prisma.ledgerEntry.findFirst({
        where: { transferId: transfer.id, accountId: transfer.fromAccountId, type: "DEBIT" },
        orderBy: { createdAt: "desc" },
        select: { balanceAfter: true },
      });
      if (debit) soldeApres = debit.balanceAfter.toString();
    }

    const marque = await marqueBanque(request.auth!.sub);
    const reference = referenceVirement(transfer);
    const identite = identiteAvis(transfer.status);

    const pdf = await genererAvisVirement({
      langue: await langueDuClient(request.auth!.sub),
      marque,
      titulaire: {
        nom: `${transfer.fromAccount.user.firstName} ${transfer.fromAccount.user.lastName}`,
        email: transfer.fromAccount.user.email,
        // Pas de numéro client : ce document est fait pour être montré à un
        // tiers, exactement comme l'attestation d'IBAN.
      },
      reference,
      virement: {
        kind: transfer.kind,
        status: transfer.status,
        amount: transfer.amount,
        currency: transfer.currency,
        note: transfer.note,
        decisionNote: transfer.decisionNote,
        requestedAt: transfer.requestedAt,
        completedAt: transfer.completedAt,
        decidedAt: transfer.decidedAt,
        cancelledAt: transfer.cancelledAt,
      },
      emetteur: {
        accountNumber: transfer.fromAccount.accountNumber,
        iban: transfer.fromAccount.iban,
      },
      beneficiaire: {
        nom: transfer.beneficiaryName,
        iban: transfer.beneficiaryIban,
        // Virement interne : le compte crédité chez OpenBanking.
        accountNumber: transfer.toAccount?.accountNumber ?? null,
        // Le nom de la banque du bénéficiaire ne vit PAS sur Transfer : il est
        // porté par le carnet (Beneficiary.bankName).
        banque: transfer.beneficiary?.bankName ?? null,
      },
      soldeApres,
    });

    const fichier = nomFichier(`avis-virement-${reference}.pdf`);

    // Notifiée AVANT l'envoi, comme les deux autres documents : une fois le flux
    // binaire parti, plus rien ne garantit qu'un travail asynchrone restant
    // s'exécute. Le href pointe sur la page des virements — c'est de là que
    // l'avis se télécharge — et non sur le tableau de bord.
    await notify(
      request.auth!.sub,
      "DOCUMENT_DOWNLOADED",
      `${identite.titre} édité`,
      `Un document « ${identite.titre} » a été édité pour l'opération ${reference}. ` +
        `Si vous n'êtes pas à l'origine de cette demande, contactez votre conseiller.`,
      "/app/transfer.html"
    );

    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `attachment; filename="${fichier}"`)
      .header("Content-Length", String(pdf.length))
      .header("Cache-Control", "no-store")
      .send(pdf);
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
   CÔTÉ BANQUE — DÉLIVRER LES DOCUMENTS D'UN TITULAIRE DONT L'ESPACE EST FERMÉ

   POURQUOI CES ROUTES EXISTENT.
   La clôture de la RELATION met User.status à CLOSED : requireClient répond
   alors 401 sur tout /api/client/*, et c'est voulu — l'espace est fermé, et on
   n'assouplit pas le verrou qui fait qu'une suspension arrête vraiment un
   client. Mais le produit PROMET par écrit, au refus de connexion
   (routes/auth.ts) comme dans la notification de clôture (routes/closure.ts),
   que « vos relevés, vos opérations et les pièces de votre dossier […] peuvent
   vous être délivrés sur demande — contactez votre conseiller ». Sans ces deux
   routes, ce conseiller n'avait littéralement RIEN à envoyer : genererReleve et
   composerExportClient n'étaient atteignables que derrière requireClient. Une
   banque ne peut pas répondre à une demande de relevé en lisant sa base à la
   main.

   CE QU'ELLES NE SONT PAS.
   Ce n'est pas une seconde porte vers le dossier : un administrateur voit DÉJÀ
   tout ce qu'elles rendent, dans la fiche client (GET /api/admin/users/:id et
   GET /api/admin/accounts/:id/ledger, `omit: SECRETS_CLIENT`). Elles ne font
   que le METTRE EN FORME — un PDF qu'on transmet, un JSON lisible par machine —
   avec les MÊMES générateurs que côté client, jamais une projection recopiée :
   le jour où lib/exportDonnees.ts se resserrera, ces routes se resserreront du
   même coup.

   CE QUI LES ENCADRE.
    · requireAdmin, comme toutes les routes /api/admin/*.
    · logAdminAction à CHAQUE appel, avec le titulaire visé : éditer le dossier
      d'un client au nom de la banque doit laisser une trace nominative, au même
      titre que la révélation d'un numéro de carte (routes/admin.ts).
    · AUCUNE notification au titulaire : sa relation est close, la notification
      n'atteindrait personne — et sur un dossier ACTIF, elle lui ferait croire
      qu'il a lui-même téléchargé le document. Le journal d'audit est la trace,
      et c'est le bon endroit.
    · AUCUNE ÉCRITURE : lecture seule du grand livre, comme le relevé client.
   ═══════════════════════════════════════════════════════════════════════════ */
export async function adminDocumentRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /** Relevé PDF d'un compte, quel que soit l'état du compte et du titulaire. */
  app.get("/api/admin/accounts/:id/statement", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Compte introuvable" });
    }

    const parsed = periodeSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const defaut = periodeParDefaut();
    const du = parsed.data.from ? debutDeJour(parsed.data.from) : defaut.du;
    const au = parsed.data.to ? finDeJour(parsed.data.to) : defaut.au;
    if (du > au) {
      return reply.code(400).send({ error: "La date de début doit précéder la date de fin." });
    }

    /* Pas de couple (id, request.auth.sub) ici : c'est la BANQUE qui édite, et
       elle édite le compte qu'on lui désigne. C'est requireAdmin qui autorise,
       et logAdminAction qui rend l'acte imputable. */
    const account = await prisma.account.findUnique({
      where: { id },
      include: {
        user: { select: { firstName: true, lastName: true, email: true, customerNumber: true } },
      },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    const ecritures = await prisma.ledgerEntry.findMany({
      where: { accountId: account.id, createdAt: { gte: du, lte: au } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true, type: true, amount: true, balanceAfter: true, note: true },
    });

    const pdf = await genererReleve({
      // La langue du titulaire : le document lui est destiné.
      langue: await langueDuClient(account.userId),
      marque: await marqueBanque(account.userId),
      titulaire: {
        nom: `${account.user.firstName} ${account.user.lastName}`,
        email: account.user.email,
        numeroClient: formatCustomerNumber(account.user.customerNumber),
      },
      compte: {
        accountNumber: account.accountNumber,
        iban: account.iban,
        type: account.type,
        currency: account.currency,
        balance: account.balance,
      },
      periode: { du, au },
      ecritures,
    });

    await logAdminAction(request.auth!.sub, "ISSUE_CLIENT_STATEMENT", "Account", id, {
      clientId: account.userId,
      numeroCompte: account.accountNumber,
      statutCompte: account.status,
      du: du.toISOString(),
      au: au.toISOString(),
      lignes: ecritures.length,
    });

    const fichier = nomFichier(`releve-${account.accountNumber}-${moisIso(au)}.pdf`);
    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `attachment; filename="${fichier}"`)
      .header("Content-Length", String(pdf.length))
      .header("Cache-Control", "no-store")
      .send(pdf);
  });

  /**
   * Export RGPD d'un titulaire, édité PAR LA BANQUE.
   *
   * Même composition, mêmes exclusions, même format que GET /api/client/export :
   * composerExportClient est appelée telle quelle. Aucun secret n'en sort, aucune
   * coordonnée de tiers en clair — la démonstration est dans lib/exportDonnees.ts
   * et elle vaut ici sans changement.
   *
   * `exposeHeadRoute: false` pour la même raison que la route cliente : une
   * requête HEAD composerait tout le dossier pour ne rien transmettre.
   */
  app.get("/api/admin/users/:id/export", { exposeHeadRoute: false }, async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    /* Les exports que le TITULAIRE a demandés lui-même. Ceux édités par la
       banque portent une action d'audit distincte et ne sont pas mêlés aux
       siens : le fichier ne doit pas lui faire croire qu'il a téléchargé ce
       qu'un conseiller a édité. */
    const precedents = await prisma.auditLog.findMany({
      where: {
        actorType: "SYSTEM",
        entityType: "User",
        entityId: id,
        action: "CLIENT_DATA_EXPORTED",
      },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { createdAt: true },
    });

    const marque = await marqueBanque(id);
    const donnees = await composerExportClient(id, {
      nomBanque: marque.nom,
      contactEmail: marque.contactEmail ?? null,
      exportsPrecedents: precedents.map((p) => p.createdAt),
    });
    if (!donnees) return reply.code(404).send({ error: "Client introuvable" });

    const corps = Buffer.from(JSON.stringify(donnees, null, 2), "utf8");

    await logAdminAction(request.auth!.sub, "ISSUE_CLIENT_DATA_EXPORT", "User", id, {
      statutTitulaire: donnees.titulaire.statutDuCompte,
      octets: corps.length,
      ip: request.ip,
    });

    const jour = new Date().toISOString().slice(0, 10);
    const numero = (formatCustomerNumber(donnees.titulaire.numeroClient) ?? "client").replace(
      /\s+/g,
      ""
    );
    const fichier = nomFichier(`export-donnees-${numero}-${jour}.json`);

    return reply
      .header("Content-Type", "application/json; charset=utf-8")
      .header(
        "Content-Disposition",
        `attachment; filename="${fichier}"; filename*=UTF-8''${encodeURIComponent(fichier)}`
      )
      .header("Content-Length", String(corps.length))
      .header("Cache-Control", "no-store")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("X-Content-Type-Options", "nosniff")
      .send(corps);
  });
}
