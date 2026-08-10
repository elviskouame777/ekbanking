import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient } from "../lib/auth.js";
import { decryptSecret, groupPan } from "../lib/crypto.js";
import { formatIban } from "../lib/iban.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { contreValeur, lireTaux } from "../lib/fx.js";
import { notifierTelegram, nomClient } from "../lib/telegram.js";
import { clientTransferView, incomingTransferView } from "./transfers.js";

const cardRequestSchema = z.object({
  accountId: z.string().uuid(),
});

/* ─── « DERNIÈRES OPÉRATIONS » : CE QUE L'ÉCRAN SERT, ET COMMENT ON REMONTE ──
   Cette route servait `take: 100` sans le dire. Deux défauts en un :

   · l'écran était trop long — cent lignes déroulées sous le solde, personne ne
     les lit ;
   · et surtout il TRONQUAIT EN SILENCE. Sur le dossier de démonstration, le
     compte porte 269 écritures depuis janvier 2025 : les 169 plus anciennes
     n'étaient atteignables par AUCUN chemin de l'écran. Un plafond muet est
     pire qu'une liste longue — le titulaire qui cherche une opération de l'an
     dernier ne trouve rien et appelle son conseiller.

   La réponse est donc en deux temps, et c'est le patron DÉJÀ ÉCRIT de la
   messagerie (routes/messages.ts, PAGE_INITIALE / PAGE_ANTERIEURE / `avant`) :
   une première page courte, puis des pages antérieures à la demande. Il n'y a
   plus de plafond du tout — on remonte jusqu'à la première écriture du compte.

   `plusAnciens` n'est JAMAIS déduit de la taille de la page rendue : on lit UNE
   écriture de plus que demandé et c'est ce surplus qui prouve qu'il en reste.
   Déduire le drapeau de `entries.length === taille` mentirait sur un compte
   dont le nombre d'écritures tombe pile sur un multiple de la page — le bouton
   « plus anciennes » resterait offert pour ne rien rendre.

   AUCUNE ÉCRITURE N'EST TOUCHÉE : findMany/count en lecture seule, lib/ledger.ts
   n'est ni importé ni appelé. Paginer un relevé ne change pas un grand livre. */

/** Écritures rendues au premier affichage du relevé. */
const LEDGER_PAGE_INITIALE = 20;

/** Écritures rendues par « opérations plus anciennes » (`?avant=`). */
const LEDGER_PAGE_ANTERIEURE = 50;

/** Curseur d'historique : l'identifiant de la DERNIÈRE écriture déjà affichée. */
const ledgerQuerySchema = z.object({
  avant: z.string().uuid().optional(),
});

export async function clientRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  app.get("/api/client/accounts", async (request) => {
    const accounts = await prisma.account.findMany({
      where: { userId: request.auth!.sub },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        accountNumber: true,
        iban: true,
        type: true,
        currency: true,
        balance: true,
        status: true,
        createdAt: true,
      },
    });
    // Les réglages sont lus UNE fois pour toute la liste : un client peut avoir
    // plusieurs comptes, il serait absurde d'interroger la banque à chaque ligne.
    const reglages = await getSiteSetting();
    const taux = lireTaux(reglages.fxRates);

    // ibanFormate : version lisible (blocs de 4) pour l'affichage, sans perdre la valeur brute.
    return accounts.map((account) => ({
      ...account,
      ibanFormate: account.iban ? formatIban(account.iban) : null,
      // Contre-valeur dans la devise de la banque, ou null quand il n'y a rien
      // à convertir. Calculée ici et non dans le navigateur : le taux ne doit
      // avoir qu'une seule source, et deux écrans ne doivent pas pouvoir
      // afficher deux conversions différentes du même solde.
      contreValeur: contreValeur(account.balance, account.currency, reglages.defaultCurrency, taux),
    }));
  });

  app.get("/api/client/accounts/:id/ledger", async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    const params = ledgerQuerySchema.safeParse(request.query);
    if (!params.success) {
      return reply.code(400).send({ error: "Curseur d'historique invalide." });
    }
    const { avant } = params.data;

    /* L'ANCRE EST RELUE SUR CE COMPTE, jamais crue sur parole. Sans ce
       `accountId`, un curseur pris sur le relevé d'un autre compte — le sien ou
       celui d'un tiers — aurait servi de point de départ à une page d'ici : la
       vérification de propriété faite plus haut ne porte que sur `:id`. */
    let ancre: { id: string; createdAt: Date } | null = null;
    if (avant) {
      ancre = await prisma.ledgerEntry.findFirst({
        where: { id: avant, accountId: id },
        select: { id: true, createdAt: true },
      });
      if (!ancre) {
        return reply.code(404).send({
          error: "Cette opération n'appartient pas à ce compte : rechargez la page.",
        });
      }
    }

    /* DÉCOUPE ÉCRITE À LA MAIN plutôt que le curseur de Prisma : deux écritures
       peuvent porter la MÊME date à la seconde près (un virement en crée deux),
       et un tri sur la seule date rendrait un ordre libre entre elles — une
       ligne serait servie deux fois, une autre jamais. Le couple (date, id) est
       unique et totalement ordonné : « strictement plus ancien que l'ancre »
       s'écrit alors sans ambiguïté, et la page suivante reprend exactement là où
       la précédente s'est arrêtée. */
    const taille = avant ? LEDGER_PAGE_ANTERIEURE : LEDGER_PAGE_INITIALE;
    const page = await prisma.ledgerEntry.findMany({
      where: {
        accountId: id,
        ...(ancre
          ? {
              OR: [
                { createdAt: { lt: ancre.createdAt } },
                { createdAt: ancre.createdAt, id: { lt: ancre.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: taille + 1,
    });

    /* Le total est servi À CHAQUE page : c'est lui qui permet à l'écran d'écrire
       « 20 opérations affichées sur 269 » au lieu de laisser croire que le
       compte n'en porte que vingt. Le relire à chaque fois plutôt que le figer
       au premier appel garde le compteur juste si un conseiller passe une
       écriture pendant que la page est ouverte. */
    const total = await prisma.ledgerEntry.count({ where: { accountId: id } });

    return {
      entries: page.slice(0, taille),
      plusAnciens: page.length > taille,
      total,
      pageInitiale: LEDGER_PAGE_INITIALE,
      pageAnterieure: LEDGER_PAGE_ANTERIEURE,
    };
  });

  app.get("/api/client/transfers", async (request) => {
    const accounts = await prisma.account.findMany({
      where: { userId: request.auth!.sub },
      select: { id: true },
    });
    const accountIds = accounts.map((a) => a.id);

    const transfers = await prisma.transfer.findMany({
      where: {
        OR: [{ fromAccountId: { in: accountIds } }, { toAccountId: { in: accountIds } }],
      },
      orderBy: { requestedAt: "desc" },
      take: 100,
    });

    // La ligne Transfer BRUTE ne sort JAMAIS : elle contient le code attendu, le code
    // saisi et le nom de stockage du justificatif. On projette exactement comme le
    // fait le détail (/api/client/transfers/:id) — l'émetteur voit son dossier, le
    // destinataire n'a droit qu'au résumé de ce qui lui arrive, pas au dialogue
    // privé entre l'émetteur et la banque.
    return transfers.map((t) =>
      t.fromAccountId && accountIds.includes(t.fromAccountId)
        ? clientTransferView(t)
        : incomingTransferView(t)
    );
  });

  // NOTE : la création de virement (POST /api/client/transfers) vit désormais dans
  // routes/transfers.ts, avec le carnet de bénéficiaires, la barre de progression et
  // les pièces réclamées par l'admin. Elle a été retirée d'ici pour qu'une seule
  // route réponde à cette URL (Fastify refuse de démarrer sur une route dupliquée).

  app.get("/api/client/cards", async (request) => {
    const accounts = await prisma.account.findMany({
      where: { userId: request.auth!.sub },
      select: { id: true },
    });
    // Liste : jamais de numéro complet ni de CVV. Ils ne sortent que par
    // POST /api/client/cards/:id/reveal, à la demande explicite du titulaire.
    return prisma.card.findMany({
      where: { accountId: { in: accounts.map((a) => a.id) } },
      orderBy: { requestedAt: "desc" },
      select: {
        id: true,
        accountId: true,
        last4: true,
        holderName: true,
        expiryMonth: true,
        expiryYear: true,
        status: true,
        // Gamme : pilote la COULEUR du visuel de la carte, rien d'autre.
        tier: true,
        // Format : VIRTUAL | PHYSICAL. Contrairement à la gamme, il porte une
        // information réelle pour le titulaire — c'est le seul endroit où la
        // banque lui dit s'il détient un objet ou un numéro.
        format: true,
        requestedAt: true,
        decidedAt: true,
        decisionNote: true,
      },
    });
  });

  app.post("/api/client/cards", async (request, reply) => {
    const parsed = cardRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const account = await prisma.account.findFirst({
      where: { id: parsed.data.accountId, userId: request.auth!.sub },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });
    /* Un compte clôturé ne porte plus de carte : la clôture vient précisément
       de désactiver les siennes (routes/closure.ts). Sans ce refus, la demande
       partait en file d'attente et un conseiller aurait pu l'activer. */
    if (account.status === "CLOSED") {
      return reply.code(409).send({
        error: "Ce compte est clôturé : aucune carte ne peut plus y être rattachée.",
      });
    }

    const card = await prisma.card.create({
      data: { accountId: account.id },
    });

    // Alerte de l'exploitant : sans elle, l'événement « carte_demandee » était
    // proposé à l'écran d'administration sans que rien ne l'émette, et une
    // demande pouvait dormir indéfiniment dans une file à validation MANUELLE.
    // Jamais attendue : la réponse au client part sans dépendre de Telegram.
    notifierTelegram("carte_demandee", "Nouvelle demande de carte", async () => [
      { label: "Client", valeur: await nomClient(request.auth!.sub) },
      { label: "Compte", valeur: account.accountNumber },
      "À traiter dans Admin → Cartes.",
    ]);

    return reply.code(201).send({
      id: card.id,
      status: card.status,
      message: "Demande de carte envoyée. Elle sera activée après validation par un administrateur.",
    });
  });

  /**
   * Révèle le numéro complet et le CVV de SA carte au titulaire.
   * La propriété est vérifiée par le compte rattaché à la carte, en partant de
   * request.auth.sub — jamais d'un identifiant fourni dans la requête.
   */
  app.post("/api/client/cards/:id/reveal", async (request, reply) => {
    const { id } = request.params as { id: string };

    const card = await prisma.card.findFirst({
      where: { id, account: { userId: request.auth!.sub } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    /* LE REFUS VIENT TOUT SEUL POUR UNE CARTE « NON ACTIVÉE » : ce test exige
       ACTIVE, et NOT_ACTIVATED ne l'est pas. C'est cohérent — une carte qui
       n'est pas encore en service n'a pas à livrer son numéro — mais le
       message ne doit pas être sec pour autant : le titulaire doit lire
       POURQUOI et QUOI FAIRE, pas « seule une carte active ». L'écran ne
       propose d'ailleurs pas le bouton dans ce cas (client-app/cards.html) ;
       cette phrase est le filet, pour un appel direct ou une carte dont
       l'état a changé pendant que la page était ouverte. */
    if (card.status !== "ACTIVE") {
      return reply.code(403).send({
        error:
          card.status === "NOT_ACTIVATED"
            ? "Cette carte n'est pas encore activée : son numéro complet sera consultable ici dès que votre conseiller aura confirmé l'activation."
            : "Seule une carte active peut être consultée. Contactez votre conseiller.",
      });
    }
    if (!card.panEncrypted) {
      return reply.code(409).send({
        error:
          "Le numéro de cette carte n'est plus disponible : elle a été émise avant la mise en place du chiffrement. Demandez sa réémission à votre conseiller.",
      });
    }

    const pan = decryptSecret(card.panEncrypted);
    const cvv = decryptSecret(card.cvvEncrypted);
    if (!pan) {
      return reply.code(409).send({
        error:
          "Le numéro de cette carte est illisible (donnée altérée ou clé de chiffrement changée). Demandez sa réémission à votre conseiller.",
      });
    }

    return reply.send({
      id: card.id,
      cardNumber: groupPan(pan),
      cvv,
      holderName: card.holderName,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      last4: card.last4,
    });
  });
}
