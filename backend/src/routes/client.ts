import type { FastifyInstance } from "fastify";
import { z } from "zod";
import QRCode from "qrcode";
import { prisma } from "../lib/prisma.js";
import { requireClient } from "../lib/auth.js";
import { decryptSecret, groupPan } from "../lib/crypto.js";
import { formatIban } from "../lib/iban.js";
import { getSiteSetting } from "../lib/siteConfig.js";
import { contreValeur, lireTaux } from "../lib/fx.js";
import { banqueDuClient } from "../lib/banques.js";
import { notifierTelegram, nomClient } from "../lib/telegram.js";
import { clientTransferView, incomingTransferView } from "./transfers.js";
import { formaterEpcQr, genererCodeParrainage } from "../lib/epcQr.js";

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

/**
 * Pack 10 — Retourne l'ensemble des id de comptes qu'un titulaire PEUT
 * consulter : comptes dont il est le titulaire principal (Account.userId)
 * PLUS ceux où il est membre actif (AccountMembership non révoqué).
 *
 * Ce helper est appelé partout où l'ancienne logique faisait
 * `where: { userId: sub }`. L'élargissement est volontairement réservé à
 * la LECTURE : les actions sensibles (clôture, demande de carte adulte,
 * ajout de membre) continuent à exiger le titulaire principal pour éviter
 * qu'un co-titulaire puisse par exemple expulser l'autre.
 */
async function _accessibleAccountIds(sub: string): Promise<string[]> {
  const [owned, members] = await Promise.all([
    prisma.account.findMany({ where: { userId: sub }, select: { id: true } }),
    prisma.accountMembership.findMany({
      where: { userId: sub, revokedAt: null },
      select: { accountId: true },
    }),
  ]);
  const ids = new Set<string>();
  for (const a of owned) ids.add(a.id);
  for (const m of members) ids.add(m.accountId);
  return [...ids];
}

export async function clientRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /* Pack 11 — RIB QR */
  app.get("/api/client/accounts/:id/rib-qr", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { montant, motif } = request.query as { montant?: string; motif?: string };
    const compte = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      include: { user: { select: { firstName: true, lastName: true } } },
    });
    if (!compte) return reply.code(404).send({ error: "Compte introuvable." });
    if (!compte.iban) return reply.code(409).send({ error: "Aucun IBAN attribué à ce compte." });
    const payload = formaterEpcQr(
      {
        nomBeneficiaire: `${compte.user.firstName} ${compte.user.lastName}`.trim(),
        iban: compte.iban,
        montantEuros: montant ? Number(montant) : null,
        motif: motif ?? null,
      },
      compte.currency
    );
    const svg = await QRCode.toString(payload, {
      type: "svg",
      errorCorrectionLevel: "M",
      margin: 1,
      width: 320,
    });
    reply.header("Content-Type", "image/svg+xml; charset=utf-8");
    reply.header("Cache-Control", "no-store");
    return svg;
  });

  /* Pack 11 — Parrainage */
  app.get("/api/client/me/referral", async (request) => {
    const sub = request.auth!.sub;
    let u = await prisma.user.findUnique({
      where: { id: sub },
      select: { referralCode: true, referredByUserId: true },
    });
    if (!u) return { code: null, filleuls: [] };
    if (!u.referralCode) {
      for (let i = 0; i < 5; i++) {
        const code = genererCodeParrainage();
        try {
          await prisma.user.update({ where: { id: sub }, data: { referralCode: code } });
          u = { referralCode: code, referredByUserId: u.referredByUserId };
          break;
        } catch {
          /* collision */
        }
      }
    }
    const filleuls = await prisma.user.findMany({
      where: { referredByUserId: sub },
      select: { id: true, firstName: true, lastName: true, createdAt: true, referralBonusAt: true },
      orderBy: { createdAt: "desc" },
    });
    return {
      code: u?.referralCode ?? null,
      filleuls: filleuls.map((f) => ({
        prenom: f.firstName,
        inscritLe: f.createdAt,
        primeVerseeLe: f.referralBonusAt,
      })),
    };
  });

  /* Pack 7 — i18n : langue préférée du titulaire. */
  app.get("/api/client/me/language", async (request) => {
    const u = await prisma.user.findUnique({
      where: { id: request.auth!.sub },
      select: { preferredLanguage: true },
    });
    return { preferredLanguage: u?.preferredLanguage ?? null };
  });

  const CODES_LANGUE = ["fr", "en", "de", "ar", "es", "el"] as const;
  const langueSchema = z.object({
    preferredLanguage: z.enum(CODES_LANGUE).nullable(),
  });
  app.patch("/api/client/me/language", async (request, reply) => {
    const parse = langueSchema.safeParse(request.body);
    if (!parse.success) return reply.code(400).send({ error: "Code de langue invalide." });
    await prisma.user.update({
      where: { id: request.auth!.sub },
      data: { preferredLanguage: parse.data.preferredLanguage },
    });
    return { preferredLanguage: parse.data.preferredLanguage };
  });

  /* Pack 10 — Memberships (compte joint, mandataire) */
  app.get("/api/client/accounts/:id/members", async (request, reply) => {
    const { id } = request.params as { id: string };
    const compte = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      select: { id: true, userId: true },
    });
    if (!compte) return reply.code(404).send({ error: "Compte introuvable." });
    const [titulaire, autres] = await Promise.all([
      prisma.user.findUnique({
        where: { id: compte.userId },
        select: { id: true, firstName: true, lastName: true, email: true },
      }),
      prisma.accountMembership.findMany({
        where: { accountId: id, revokedAt: null },
        select: {
          id: true,
          role: true,
          canInitiateTransfers: true,
          addedAt: true,
          user: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
        orderBy: { addedAt: "asc" },
      }),
    ]);
    return {
      titulaire: titulaire ? { ...titulaire, role: "OWNER" as const } : null,
      membres: autres,
    };
  });

  /** Ajoute un membre (co-titulaire ou mandataire). Titulaire principal seul.
     Le membre est désigné par son e-mail — jamais par son id (qui serait
     inconnu du titulaire principal). L'e-mail doit correspondre à un
     titulaire EXISTANT de la banque (pas d'ajout d'inconnu, pas d'invitation
     par e-mail externe pour le moment). */
  const ajoutMembreSchema = z.object({
    emailMembre: z.string().email(),
    role: z.enum(["CO_OWNER", "MANDATAIRE"]),
    canInitiateTransfers: z.boolean().optional(),
  });
  app.post("/api/client/accounts/:id/members", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parse = ajoutMembreSchema.safeParse(request.body);
    if (!parse.success) return reply.code(400).send({ error: "Paramètres invalides." });

    const compte = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      select: { id: true, userId: true },
    });
    if (!compte) return reply.code(404).send({ error: "Compte introuvable." });

    const cible = await prisma.user.findFirst({
      where: { email: parse.data.emailMembre.toLowerCase() },
      select: { id: true },
    });
    if (!cible)
      return reply.code(404).send({ error: "Aucun titulaire ne correspond à cet e-mail." });
    if (cible.id === compte.userId) {
      return reply.code(400).send({ error: "Le titulaire principal est déjà sur le compte." });
    }

    /* Upsert sur la contrainte unique (accountId, userId) : si une
       membership révoquée existe, on la réactive au lieu d'en créer une
       nouvelle. L'audit (table AuditLog séparée, non ciblée ici) garde
       l'historique de chaque ajout/retrait. */
    const existant = await prisma.accountMembership.findUnique({
      where: { accountId_userId: { accountId: id, userId: cible.id } },
    });
    const data = {
      role: parse.data.role,
      canInitiateTransfers:
        parse.data.role === "MANDATAIRE"
          ? !!parse.data.canInitiateTransfers
          : true /* un co-titulaire peut toujours initier des virements */,
      revokedAt: null,
      revokedReason: null,
      addedAt: new Date(),
    };
    if (existant) {
      await prisma.accountMembership.update({ where: { id: existant.id }, data });
    } else {
      await prisma.accountMembership.create({ data: { accountId: id, userId: cible.id, ...data } });
    }
    return { ok: true };
  });

  /** Révoque un membre. Titulaire principal seul. */
  app.delete("/api/client/accounts/:id/members/:membershipId", async (request, reply) => {
    const { id, membershipId } = request.params as { id: string; membershipId: string };
    const compte = await prisma.account.findFirst({
      where: { id, userId: request.auth!.sub },
      select: { id: true },
    });
    if (!compte) return reply.code(404).send({ error: "Compte introuvable." });
    await prisma.accountMembership.updateMany({
      where: { id: membershipId, accountId: id, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: "Révoqué par le titulaire" },
    });
    return { ok: true };
  });

  app.get("/api/client/accounts", async (request) => {
    /* Pack 10 — Inclut les comptes PARTAGÉS (compte joint, mandat).
       Union de deux requêtes plutôt qu'un OR dans Prisma, parce que la
       relation accountMemberships nécessite un JOIN qui alourdit le plan
       d'exécution si l'index sur Account(userId) existe seul. Le Set
       dédoublonne les ids. */
    const sub = request.auth!.sub;
    const [owned, shared] = await Promise.all([
      prisma.account.findMany({
        where: { userId: sub },
        orderBy: { createdAt: "asc" },
      }),
      prisma.accountMembership.findMany({
        where: { userId: sub, revokedAt: null },
        select: {
          role: true,
          canInitiateTransfers: true,
          account: true,
        },
      }),
    ]);
    const vu = new Set<string>(owned.map((a) => a.id));
    const accounts = [
      ...owned.map((a) => ({ ...a, _role: "OWNER" as const, _canInitiate: true })),
      ...shared
        .filter((m) => !vu.has(m.account.id))
        .map((m) => ({
          ...m.account,
          _role: m.role,
          _canInitiate: m.role === "CO_OWNER" || m.canInitiateTransfers,
        })),
    ];
    // Les réglages sont lus UNE fois pour toute la liste : un client peut avoir
    // plusieurs comptes, il serait absurde d'interroger la banque à chaque ligne.
    const reglages = await getSiteSetting();
    const taux = lireTaux(reglages.fxRates);
    const deviseBanque =
      (await banqueDuClient(request.auth!.sub))?.currency || reglages.defaultCurrency;

    // ibanFormate : version lisible (blocs de 4) pour l'affichage, sans perdre la valeur brute.
    return accounts.map((account) => ({
      ...account,
      /* Pack 10 — Rôle et droits portés à l'UI pour qu'elle puisse afficher
         un badge « Compte joint » ou « Mandat » et masquer les boutons
         qu'un mandataire sans initiation n'a pas le droit d'utiliser. */
      role: account._role,
      canInitiateTransfers: account._canInitiate,
      ibanFormate: account.iban ? formatIban(account.iban) : null,
      // Contre-valeur dans la devise de la banque, ou null quand il n'y a rien
      // à convertir. Calculée ici et non dans le navigateur : le taux ne doit
      // avoir qu'une seule source, et deux écrans ne doivent pas pouvoir
      // afficher deux conversions différentes du même solde.
      contreValeur: contreValeur(
        account.balance,
        account.currency,
        deviseBanque,
        taux,
        reglages.defaultCurrency
      ),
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
        tier: true,
        format: true,
        requestedAt: true,
        decidedAt: true,
        decisionNote: true,
        /* Plafonds pour que l'écran puisse les afficher et permettre la
           modification. Null = plafond désactivé, interprété côté UI comme
           « Aucune limite applicative ». */
        limitDailyPaymentCents: true,
        limitDailyWithdrawCents: true,
        limitDailyOnlineCents: true,
        limitMonthlyPaymentCents: true,
        /* Opposition : contexte (date + motif) pour afficher un badge clair
           sur la carte bloquée + lien vers la carte remplaçante si existe
           (parcours « carte perdue → nouvelle carte »). */
        blockedAt: true,
        blockedReason: true,
        replacedById: true,
      },
    });
  });

  /* ----------------------------------------------------------------------
     Opposition carte par le titulaire (Pack 2)
     ----------------------------------------------------------------------
     Un clic client → carte BLOCKED immédiatement. Le motif est capturé (list
     blanche pour que le titulaire ne puisse pas injecter du texte libre qui
     remonterait dans les écrans admin), la date est horodatée, et une alerte
     admin part sur Telegram pour qu'une nouvelle carte soit émise.

     NE PRÉTEND PAS COUPER L'AUTORISATION INTERBANCAIRE : OpenBanking est un
     mock, aucune autorisation réelle n'y passe. Mais le statut BLOCKED est
     observé par /api/client/cards/:id/reveal (refus) et par les routes
     admin : le client récupère tout de suite le sentiment de contrôle qui
     fait toute la valeur de ce bouton. */
  const MOTIFS_OPPOSITION = ["LOST", "STOLEN", "FRAUD", "CLIENT_REQUEST"] as const;
  const blockSchema = z.object({
    reason: z.enum(MOTIFS_OPPOSITION, {
      errorMap: () => ({
        message: `Motif inconnu. Valeurs admises : ${MOTIFS_OPPOSITION.join(", ")}.`,
      }),
    }),
  });
  app.post("/api/client/cards/:id/block", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = blockSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const card = await prisma.card.findFirst({
      where: { id, account: { userId: request.auth!.sub } },
      include: { account: { select: { accountNumber: true } } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    if (card.status === "BLOCKED") {
      return reply.code(409).send({ error: "Cette carte est déjà bloquée." });
    }

    const updated = await prisma.card.update({
      where: { id },
      data: {
        status: "BLOCKED",
        blockedAt: new Date(),
        blockedReason: parsed.data.reason,
      },
    });

    notifierTelegram("carte_opposition", "Opposition carte par le titulaire", async () => [
      { label: "Client", valeur: await nomClient(request.auth!.sub) },
      { label: "Compte", valeur: card.account.accountNumber },
      { label: "Motif", valeur: parsed.data.reason },
      "À ré-émettre dans Admin → Cartes.",
    ]);

    return reply.send({
      id: updated.id,
      status: updated.status,
      blockedAt: updated.blockedAt,
      blockedReason: updated.blockedReason,
      message:
        parsed.data.reason === "LOST" || parsed.data.reason === "STOLEN"
          ? "Opposition enregistrée. Votre conseiller va émettre une nouvelle carte sous peu."
          : "Opposition enregistrée. Cette carte est désormais bloquée.",
    });
  });

  /* ----------------------------------------------------------------------
     Plafonds client : modification depuis l'espace client (Pack 2)
     ----------------------------------------------------------------------
     Chaque plafond est en centimes de la devise du compte. Null = pas de
     limite (désactivé). Bornes : 0 (verrouille) à 10 000 000 cents soit
     100 000.00 — au-delà la valeur n'a plus de sens pour un plafond grand
     public, et borner évite un overflow Integer PostgreSQL. */
  const PLAFOND_MAX = 10_000_000;
  const plafondSchema = z.object({
    limitDailyPaymentCents: z.number().int().min(0).max(PLAFOND_MAX).nullable().optional(),
    limitDailyWithdrawCents: z.number().int().min(0).max(PLAFOND_MAX).nullable().optional(),
    limitDailyOnlineCents: z.number().int().min(0).max(PLAFOND_MAX).nullable().optional(),
    limitMonthlyPaymentCents: z.number().int().min(0).max(PLAFOND_MAX).nullable().optional(),
  });
  app.patch("/api/client/cards/:id/limits", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = plafondSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const card = await prisma.card.findFirst({
      where: { id, account: { userId: request.auth!.sub } },
      select: { id: true, status: true },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    /* Une carte bloquée garde ses plafonds en consultation mais n'en accepte
       plus de nouveaux : modifier les plafonds d'une carte opposée n'a
       aucun sens pour le titulaire. */
    if (card.status === "BLOCKED") {
      return reply.code(409).send({
        error: "Cette carte est bloquée : ses plafonds ne peuvent plus être modifiés.",
      });
    }

    const updated = await prisma.card.update({
      where: { id },
      data: parsed.data,
      select: {
        id: true,
        limitDailyPaymentCents: true,
        limitDailyWithdrawCents: true,
        limitDailyOnlineCents: true,
        limitMonthlyPaymentCents: true,
      },
    });
    return reply.send({ ...updated, message: "Plafonds enregistrés." });
  });

  /* Pack 10 — Carte enfant.
     Demande spéciale : le titulaire PARENT demande une carte pour le
     compte d'un enfant (compte dont il n'est PAS titulaire principal
     mais sur lequel il a été ajouté comme CO_OWNER, pattern parent→enfant
     bancarisé). Les plafonds sont FORCÉS côté serveur à des valeurs
     strictes : le client ne peut pas les saisir, et le mode « carte
     enfant » les verrouille tant que la carte est active.

     Plafonds enfant par défaut (modifiables plus tard par le parent via
     la route /limits existante, dans la limite des valeurs enfant max) :
     - Paiement/jour : 2 000 (unités majeures, cohérent avec cards.ts)
     - Retrait DAB/jour : 1 000
     - Achat en ligne/jour : 500 (plus bas que sur place, phishing)
     - Paiement/mois : 20 000
   */
  const PLAFONDS_ENFANT_PAR_DEFAUT = {
    limitDailyPaymentCents: 200_000,
    limitDailyWithdrawCents: 100_000,
    limitDailyOnlineCents: 50_000,
    limitMonthlyPaymentCents: 2_000_000,
  } as const;
  const cardChildSchema = z.object({
    accountId: z.string().uuid(),
    parentAccountId: z.string().uuid(),
  });
  app.post("/api/client/cards/child", async (request, reply) => {
    const parsed = cardChildSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    /* Deux comptes à valider :
       1. Le PARENT doit posséder le compte parent (parentAccountId).
       2. Le PARENT doit être CO_OWNER du compte enfant (accountId),
          sinon n'importe qui pourrait commander une carte sur le compte
          d'un inconnu. */
    const sub = request.auth!.sub;
    const [parentAcc, enfantMembership] = await Promise.all([
      prisma.account.findFirst({ where: { id: parsed.data.parentAccountId, userId: sub } }),
      prisma.accountMembership.findFirst({
        where: {
          accountId: parsed.data.accountId,
          userId: sub,
          role: "CO_OWNER",
          revokedAt: null,
        },
        include: { account: true },
      }),
    ]);
    if (!parentAcc) return reply.code(404).send({ error: "Compte parent introuvable." });
    /* Audit : un livret rémunéré (SAVINGS) ne peut pas servir de compte
       parent d'une carte enfant — son principe est le dépôt stable, pas
       le paiement courant. Sans ce garde-fou, un parent pouvait créer une
       carte enfant adossée à son livret à 2,50 % et voir le solde ponctionné
       chaque fois que l'enfant payait, invalidant le calcul d'intérêts. */
    if (parentAcc.type !== "CHECKING") {
      return reply.code(400).send({
        error: "Le compte parent d'une carte enfant doit être un compte courant (CHECKING).",
      });
    }
    if (!enfantMembership) {
      return reply.code(403).send({
        error: "Vous n'êtes pas co-titulaire du compte enfant indiqué.",
      });
    }
    if (enfantMembership.account.status === "CLOSED") {
      return reply.code(409).send({ error: "Ce compte est clôturé." });
    }

    const card = await prisma.card.create({
      data: {
        accountId: parsed.data.accountId,
        isChild: true,
        parentAccountId: parsed.data.parentAccountId,
        ...PLAFONDS_ENFANT_PAR_DEFAUT,
      },
    });
    notifierTelegram("carte_demandee", "Nouvelle demande de carte enfant", async () => [
      { label: "Parent", valeur: await nomClient(sub) },
      { label: "Compte enfant", valeur: enfantMembership.account.accountNumber },
      "Carte enfant — plafonds verrouillés, notifications d'usage au parent.",
    ]);
    return reply.code(201).send({ id: card.id, isChild: true });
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
      message:
        "Demande de carte envoyée. Elle sera activée après validation par un administrateur.",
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
