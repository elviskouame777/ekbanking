import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import type { Beneficiary, Transfer } from "@prisma/client";
import { prisma, SECRETS_CLIENT } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { scopeWhereUser } from "../lib/scopeUtilisateurs.js";
import { logAdminAction } from "../lib/audit.js";
import { controlerIban, normalizeIban } from "../lib/iban.js";
/* Virement par pays : la table des pays, la déduction du canal (SEPA / SWIFT /
   norme locale) et les contrôles de clé vivent dans UN seul module, qui importe
   lib/iban.ts au lieu de le réécrire. */
import {
  PAYS_BENEFICIAIRES,
  CANAUX,
  validerCoordonnees,
  canalDuPays,
  nomDuPays,
  libelleCanal,
  resumeCoordonnees,
  coordonneeMasquee,
  type CanalVirement,
} from "../lib/coordonneesBancaires.js";
import {
  executeInternalTransfer,
  executeExternalTransfer,
  InsufficientFundsError,
} from "../lib/ledger.js";
import {
  notifierTelegram,
  nomClient,
  nomAdmin,
  titulaireDuCompte,
  ibanMasque,
  montantLisible,
  compteMasque,
} from "../lib/telegram.js";
import { notifierParEmail, baseUrlPublique } from "../lib/mailer.js";
// Référence de l'opération (« VIR-… ») : source UNIQUE, partagée avec l'avis de
// virement PDF (routes/documents.ts). Ne jamais la re-dériver ailleurs.
import { referenceVirement } from "../lib/identifiers.js";
import {
  storePrivateDocument,
  readPrivateDocument,
  deletePrivateDocument,
  nomDeTelechargement,
  normaliserNomDepose,
  PrivateFileError,
  MAX_DOCUMENT_BYTES,
} from "../lib/privateFiles.js";
import { nombre, type Langue } from "../lib/formats.js";

/**
 * Cycle de vie complet du virement (client + admin) et carnet de bénéficiaires.
 *
 * Règle cardinale : l'argent ne bouge QU'À progress = 100, par un appel à
 * executeInternalTransfer / executeExternalTransfer. Aucune écriture au registre
 * n'est produite avant. On ne touche jamais Account.balance directement.
 */

// ─────────────────────────────────────────────────────────────
// Constantes et utilitaires
// ─────────────────────────────────────────────────────────────

/** Gel de 24 h d'un bénéficiaire fraîchement ajouté. */
const COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** Paliers d'avancement : 10 à la création puis 25 / 50 / 75 / 100. */
const PROGRESS_STEPS = [10, 25, 50, 75, 100] as const;

/** Alphabet du code de validation : ni 0/O ni 1/I, illisibles au téléphone. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

/** Statuts au-delà desquels plus aucune action n'est possible. */
const TERMINAL_STATUSES = ["COMPLETED", "REJECTED", "CANCELLED"] as const;

function generateValidationCode(): string {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET.charAt(crypto.randomInt(0, CODE_ALPHABET.length));
  }
  return out;
}

function nextProgress(current: number): number {
  return PROGRESS_STEPS.find((step) => step > current) ?? 100;
}

function isTerminal(status: Transfer["status"]): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * Message renvoyé quand la revendication atomique d'un virement échoue : quelqu'un
 * (un second clic, l'annulation du client) est passé entre la lecture et l'écriture.
 */
const STATE_CHANGED =
  "Ce virement a changé d'état entre-temps (autre validation, annulation du client). Rien n'a été modifié : rechargez la fiche.";

/** Refus métier levé à l'intérieur d'une transaction, pour l'annuler entièrement. */
class TransferRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferRuleError";
  }
}

/** Message lisible expliquant pourquoi un virement n'accepte plus d'action. */
function terminalMessage(status: Transfer["status"]): string {
  if (status === "COMPLETED") return "Ce virement a déjà été exécuté.";
  if (status === "REJECTED") return "Ce virement a été rejeté.";
  return "Ce virement a été annulé.";
}

function isBeneficiaryUsable(beneficiary: Beneficiary, now = new Date()): boolean {
  if (beneficiary.status === "BLOCKED") return false;
  if (beneficiary.status === "ACTIVE") return true;
  return beneficiary.usableAt.getTime() <= now.getTime();
}

function remainingCooldownMs(beneficiary: Beneficiary, now = new Date()): number {
  if (beneficiary.status === "ACTIVE") return 0;
  if (beneficiary.status === "BLOCKED") return 0;
  return Math.max(0, beneficiary.usableAt.getTime() - now.getTime());
}

/**
 * Canal d'acheminement AFFICHABLE d'un bénéficiaire.
 *
 * `channel` est la valeur ENREGISTRÉE au moment de la création : c'est elle qui
 * fait foi, et elle n'est jamais recalculée — une évolution de la table des pays
 * ne doit pas réécrire l'acheminement d'un bénéficiaire déjà au carnet.
 *
 * Elle est nulle pour toute la clientèle d'AVANT le virement par pays. Pour
 * ceux-là, et pour l'AFFICHAGE SEULEMENT, on déduit un canal du pays de l'IBAN :
 * un carnet existant continue donc de se lire, au lieu d'afficher un vide. Rien
 * n'est écrit en base par cette déduction.
 */
function canalAffiche(b: {
  channel: string | null;
  country: string | null;
  iban: string | null;
}): CanalVirement | null {
  if (b.channel) return b.channel as CanalVirement;
  if (b.country) return canalDuPays(b.country);
  if (b.iban) return canalDuPays(b.iban.slice(0, 2)) ?? "SWIFT";
  return null;
}

function beneficiaryView(beneficiary: Beneficiary, now = new Date()) {
  const canal = canalAffiche(beneficiary);
  return {
    id: beneficiary.id,
    label: beneficiary.label,
    kind: beneficiary.kind,
    accountNumber: beneficiary.accountNumber,
    iban: beneficiary.iban,
    bankName: beneficiary.bankName,
    // ── Virement par pays ────────────────────────────────────────────
    country: beneficiary.country,
    paysNom: nomDuPays(beneficiary.country),
    /** Canal ENREGISTRÉ (null pour un bénéficiaire d'avant le chantier). */
    channel: beneficiary.channel,
    /** Canal à AFFICHER : l'enregistré, ou celui déduit de l'IBAN à défaut. */
    canal,
    canalLibelle: libelleCanal(canal),
    bic: beneficiary.bic,
    transitNumber: beneficiary.transitNumber,
    institutionNumber: beneficiary.institutionNumber,
    routingNumber: beneficiary.routingNumber,
    foreignAccountNumber: beneficiary.foreignAccountNumber,
    /** Résumé en une ligne, pour les listes et les récapitulatifs. */
    coordonnees: resumeCoordonnees({ ...beneficiary, channel: canal }),
    status: beneficiary.status,
    createdAt: beneficiary.createdAt,
    usableAt: beneficiary.usableAt,
    approvedAt: beneficiary.approvedAt,
    utilisable: isBeneficiaryUsable(beneficiary, now),
    disponibleDans: remainingCooldownMs(beneficiary, now),
  };
}

/**
 * Projection d'un virement destinée au CLIENT.
 * N'expose jamais validationCode ni le nom de stockage du justificatif.
 */
export function clientTransferView(transfer: Transfer) {
  return {
    id: transfer.id,
    kind: transfer.kind,
    fromAccountId: transfer.fromAccountId,
    toAccountId: transfer.toAccountId,
    beneficiaryId: transfer.beneficiaryId,
    beneficiaryName: transfer.beneficiaryName,
    beneficiaryIban: transfer.beneficiaryIban,
    /* Instantané des coordonnées, figé à la demande : le bénéficiaire peut
       avoir quitté le carnet, l'ordre reste lisible tel qu'il a été donné. */
    beneficiaryCountry: transfer.beneficiaryCountry,
    beneficiaryPaysNom: nomDuPays(transfer.beneficiaryCountry),
    beneficiaryChannel: transfer.beneficiaryChannel,
    beneficiaryCanalLibelle: libelleCanal(transfer.beneficiaryChannel),
    beneficiaryBic: transfer.beneficiaryBic,
    beneficiaryBankName: transfer.beneficiaryBankName,
    beneficiaryTransitNumber: transfer.beneficiaryTransitNumber,
    beneficiaryInstitutionNumber: transfer.beneficiaryInstitutionNumber,
    beneficiaryRoutingNumber: transfer.beneficiaryRoutingNumber,
    beneficiaryForeignAccountNumber: transfer.beneficiaryForeignAccountNumber,
    beneficiaryCoordonnees: resumeCoordonnees({
      channel: transfer.beneficiaryChannel,
      iban: transfer.beneficiaryIban,
      bic: transfer.beneficiaryBic,
      transitNumber: transfer.beneficiaryTransitNumber,
      institutionNumber: transfer.beneficiaryInstitutionNumber,
      routingNumber: transfer.beneficiaryRoutingNumber,
      foreignAccountNumber: transfer.beneficiaryForeignAccountNumber,
    }),
    amount: transfer.amount,
    currency: transfer.currency,
    note: transfer.note,
    status: transfer.status,
    progress: transfer.progress,
    requirement: transfer.requirement,
    // Message de l'admin (mise en attente / rejet / annulation) affiché au client.
    decisionNote: transfer.decisionNote,
    requestedAt: transfer.requestedAt,
    decidedAt: transfer.decidedAt,
    codeRequestedAt: transfer.codeRequestedAt,
    codeSubmittedAt: transfer.codeSubmittedAt,
    codeVerifiedAt: transfer.codeVerifiedAt,
    documentRequestedAt: transfer.documentRequestedAt,
    documentOriginalName: transfer.documentOriginalName,
    documentUploadedAt: transfer.documentUploadedAt,
    documentVerifiedAt: transfer.documentVerifiedAt,
    cancelledAt: transfer.cancelledAt,
    completedAt: transfer.completedAt,
    /* Pack 3 — Programmation / récurrence / instantané : exposés pour que
       l'espace client puisse afficher « Programmé le 15/01 », « Mensuel
       jusqu'au 31/12 » et un badge URGENT, et pour que l'admin voie la même
       information dans sa propre vue (admin.ts réutilise ce view). */
    scheduledFor: transfer.scheduledFor,
    recurringFreq: transfer.recurringFreq,
    recurringUntil: transfer.recurringUntil,
    parentTransferId: transfer.parentTransferId,
    isInstantRequested: transfer.isInstantRequested,
  };
}

/**
 * Projection destinée au DESTINATAIRE d'un virement interne.
 * Il a le droit de savoir qu'une somme lui arrive, mais le dialogue entre
 * l'émetteur et la banque (message de mise en attente, code réclamé,
 * justificatif fourni) ne le regarde pas.
 */
export function incomingTransferView(transfer: Transfer) {
  return {
    id: transfer.id,
    kind: transfer.kind,
    sens: "ENTRANT" as const,
    toAccountId: transfer.toAccountId,
    amount: transfer.amount,
    currency: transfer.currency,
    note: transfer.note,
    status: transfer.status,
    progress: transfer.progress,
    requestedAt: transfer.requestedAt,
    completedAt: transfer.completedAt,
  };
}

/**
 * Alerte Telegram d'un virement demandé. Déclenchée SANS attente : la réponse
 * au client part immédiatement, que Telegram réponde ou non.
 * L'IBAN du bénéficiaire n'y figure que masqué (quatre derniers caractères).
 */
function alerterVirementCree(userId: string, transfer: Transfer, compteSource: string) {
  notifierTelegram("virement_cree", "Nouveau virement demandé", async () => [
    { label: "Client", valeur: await nomClient(userId) },
    { label: "Montant", valeur: montantLisible(transfer.amount, transfer.currency) },
    { label: "Type", valeur: transfer.kind === "INTERNAL" ? "interne" : "externe" },
    { label: "Bénéficiaire", valeur: transfer.beneficiaryName },
    { label: "Pays du bénéficiaire", valeur: nomDuPays(transfer.beneficiaryCountry) },
    { label: "Canal", valeur: libelleCanal(transfer.beneficiaryChannel) },
    { label: "IBAN", valeur: ibanMasque(transfer.beneficiaryIban) },
    /* Coordonnées locales : masquées comme l'IBAN. Voir la règle écrite à
       l'ajout d'un bénéficiaire — ces messages sortent de la banque. */
    { label: "Routing ABA (US)", valeur: coordonneeMasquee(transfer.beneficiaryRoutingNumber) },
    { label: "Transit (CA)", valeur: coordonneeMasquee(transfer.beneficiaryTransitNumber) },
    {
      label: "Compte étranger",
      valeur: coordonneeMasquee(transfer.beneficiaryForeignAccountNumber),
    },
    { label: "Compte débité", valeur: compteMasque(compteSource) },
    { label: "Motif", valeur: transfer.note },
    "À valider dans Admin → Virements.",
  ]);
}

/**
 * Alerte Telegram d'une décision sur un virement (admin ou client).
 * `qui` est résolu paresseusement : aucune lecture supplémentaire n'a lieu sur
 * le chemin critique de la décision.
 */
function alerterDecisionVirement(
  titre: string,
  transfer: Transfer,
  qui: () => Promise<string>,
  complements: LigneDecision[] = []
) {
  notifierTelegram("virement_decision", titre, async () => [
    { label: "Décidé par", valeur: await qui() },
    { label: "Client", valeur: (await titulaireDuCompte(transfer.fromAccountId)).nom },
    { label: "Montant", valeur: montantLisible(transfer.amount, transfer.currency) },
    { label: "Bénéficiaire", valeur: transfer.beneficiaryName },
    { label: "Type", valeur: transfer.kind === "INTERNAL" ? "interne" : "externe" },
    ...complements,
  ]);
}

type LigneDecision = string | { label: string; valeur: unknown };

/**
 * Courrier au DONNEUR D'ORDRE après une décision définitive sur son virement.
 *
 * Comme alerterDecisionVirement, l'appel n'est PAS attendu : l'argent a déjà
 * bougé (ou le refus est déjà écrit), rien de ce qui se passe ici ne peut le
 * remettre en cause. La lecture de l'adresse du titulaire se fait elle aussi
 * hors du chemin critique, et une seule fois pour les deux résolutions.
 */
function alerterClientVirement(
  cle: "virement_execute" | "virement_rejete",
  transfer: Transfer,
  complements: Record<string, unknown> = {}
) {
  let charge: Promise<{ email: string; prenom: string } | null> | null = null;
  const titulaire = () => {
    if (!charge) {
      charge = (async () => {
        if (!transfer.fromAccountId) return null;
        const compte = await prisma.account.findUnique({
          where: { id: transfer.fromAccountId },
          select: { user: { select: { email: true, firstName: true } } },
        });
        if (!compte?.user?.email) return null;
        return { email: compte.user.email, prenom: compte.user.firstName };
      })();
    }
    return charge;
  };

  notifierParEmail(
    cle,
    async () => (await titulaire())?.email ?? null,
    async () => ({
      prenom: (await titulaire())?.prenom ?? "",
      montant: (langue: Langue) => nombre(transfer.amount, transfer.currency, langue),
      devise: transfer.currency,
      beneficiaire: transfer.beneficiaryName ?? "bénéficiaire non renseigné",
      reference: referenceVirement(transfer),
      lienEspace: `${baseUrlPublique()}/app/login.html`,
      ...complements,
    })
  );
}

/** En-têtes de téléchargement d'un justificatif (jamais rendu inline).
 *
 * ⚠️ LE NOM RENDU EST COMPOSÉ PAR LE SERVEUR. `documentOriginalName` reste
 * affiché à l'écran, mais il ne nomme plus le fichier écrit sur le poste du
 * conseiller : nom et extension sont choisis par le client, et `attachment` +
 * `nosniff` + `sandbox` ne protègent qu'une navigation, pas un fetch() suivi
 * d'un a.download. Même règle que le dossier client (routes/clientDocuments.ts).
 */
function sendDocument(reply: FastifyReply, transfer: Transfer, buffer: Buffer) {
  const nom = nomDeTelechargement(
    `justificatif ${referenceVirement(transfer)}`,
    transfer.documentMimeType
  );
  reply.header("Content-Type", transfer.documentMimeType ?? "application/octet-stream");
  reply.header(
    "Content-Disposition",
    `attachment; filename="${nom}"; filename*=UTF-8''${encodeURIComponent(nom)}`
  );
  reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Cache-Control", "no-store");
  return reply.send(buffer);
}

// ─────────────────────────────────────────────────────────────
// Schémas de validation
// ─────────────────────────────────────────────────────────────

/**
 * Le schéma reste PERMISSIF sur la forme des coordonnées : c'est
 * validerCoordonnees (lib/coordonneesBancaires.ts) qui juge, parce que
 * l'obligation dépend du PAYS et qu'un message zod (« String must contain at
 * most 9 character(s) ») ne dit rien d'utile à un client qui s'est trompé d'un
 * chiffre dans un routing number.
 */
const beneficiaryCreateSchema = z
  .object({
    label: z.string().trim().min(1, "Libellé requis").max(120),
    kind: z.enum(["INTERNAL", "EXTERNAL"]),
    accountNumber: z.string().trim().max(40).optional(),
    iban: z.string().trim().max(40).optional(),
    bankName: z.string().trim().max(120).optional(),
    /** Pays du bénéficiaire (ISO 3166-1 alpha-2). Absent = saisie d'héritage. */
    country: z.string().trim().max(2).optional(),
    bic: z.string().trim().max(14).optional(),
    transitNumber: z.string().trim().max(12).optional(),
    institutionNumber: z.string().trim().max(8).optional(),
    routingNumber: z.string().trim().max(14).optional(),
    foreignAccountNumber: z.string().trim().max(40).optional(),
  })
  .transform((v) => ({
    ...v,
    accountNumber: v.accountNumber || undefined,
    iban: v.iban || undefined,
    bankName: v.bankName || undefined,
    country: v.country || undefined,
    bic: v.bic || undefined,
    transitNumber: v.transitNumber || undefined,
    institutionNumber: v.institutionNumber || undefined,
    routingNumber: v.routingNumber || undefined,
    foreignAccountNumber: v.foreignAccountNumber || undefined,
  }));

/* Pack 3 — Fréquences de récurrence admises. La casse de l'enum Prisma n'est
   pas imposée côté API : on reçoit en MAJUSCULES ou en kebab-case et on
   normalise à l'enregistrement. */
const FREQUENCES_RECURRENCE = ["WEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"] as const;
type FrequenceRecurrence = (typeof FREQUENCES_RECURRENCE)[number];

const transferCreateSchema = z
  .object({
    beneficiaryId: z.string().uuid("Bénéficiaire invalide"),
    amount: z.number().positive("Le montant doit être strictement positif").finite(),
    note: z.string().trim().max(280).optional(),
    /// Optionnel : si le client n'a qu'un seul compte, on le déduit.
    fromAccountId: z.string().uuid().optional(),
    /* Pack 3 — Programmation. ISO 8601 (datetime-local du navigateur donne ça).
       Si posée ET > maintenant, le virement est créé en SCHEDULED, un ticker le
       promeut en PENDING à l'heure dite. Omise ou dans le passé = exécution
       immédiate (comportement historique). */
    scheduledFor: z.string().datetime({ offset: true }).optional(),
    /* Récurrence : fréquence + date de fin optionnelle. Sans scheduledFor on
       refuse (récurrence sans point de départ = non-sens — le client doit
       choisir la première exécution, même si c'est aujourd'hui). */
    recurringFreq: z.enum(FREQUENCES_RECURRENCE).optional(),
    recurringUntil: z.string().datetime({ offset: true }).optional(),
    /* Instantané : simple drapeau UI, affiche « URGENT » dans la file admin. */
    isInstantRequested: z.boolean().optional(),
  })
  .refine((v) => !v.recurringFreq || v.scheduledFor, {
    message: "Un virement récurrent doit avoir une première date d'exécution (scheduledFor).",
    path: ["recurringFreq"],
  })
  .refine((v) => !v.recurringUntil || v.recurringFreq, {
    message: "recurringUntil n'a de sens qu'avec recurringFreq.",
    path: ["recurringUntil"],
  });

/* Pack 3 — Décalage temporel en avant selon la fréquence. Ne touche pas au
   fuseau horaire : setMonth/setDate/setFullYear restent en heure locale de la
   base, ce qui est le comportement Postgres attendu pour « dans 1 mois ».

   PIÈGE JS corrigé ici : `new Date(2027-01-31).setMonth(+1)` donne le 3 mars
   (février n'a pas de 31 → report sur le mois d'après, puis drift définitif
   sur le 3 chaque mois). Un virement de loyer programmé le 31 sautait février
   PUIS se décalait au 3 pour toujours. Idem QUARTERLY avec le 31. On clamp
   désormais sur le dernier jour du mois cible. */
function ajouterMoisClampe(d: Date, n: number): Date {
  const jour = d.getDate();
  const h = d.getHours(),
    m = d.getMinutes(),
    s = d.getSeconds(),
    ms = d.getMilliseconds();
  /* On pose d'abord le jour 1 pour éviter l'overflow pendant le setMonth. */
  const base = new Date(d.getFullYear(), d.getMonth() + n, 1, h, m, s, ms);
  const dernierJour = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
  base.setDate(Math.min(jour, dernierJour));
  return base;
}

export function prochaineDateRecurrence(from: Date, freq: FrequenceRecurrence): Date {
  const d = new Date(from.getTime());
  switch (freq) {
    case "WEEKLY":
      d.setDate(d.getDate() + 7);
      return d;
    case "MONTHLY":
      return ajouterMoisClampe(d, 1);
    case "QUARTERLY":
      return ajouterMoisClampe(d, 3);
    case "YEARLY": {
      /* YEARLY : même piège sur le 29 février d'une année bissextile → 1er mars.
         On clamp via la même mécanique en passant 12 mois. */
      return ajouterMoisClampe(d, 12);
    }
  }
}

const codeSubmitSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, "Code requis")
    .max(32)
    .transform((v) => v.toUpperCase()),
});

const reasonSchema = z.object({ reason: z.string().trim().min(1).max(280) });
const optionalReasonSchema = z.object({ reason: z.string().trim().max(280).optional() });

// ─────────────────────────────────────────────────────────────
// Routes CLIENT
// ─────────────────────────────────────────────────────────────

async function clientTransferRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /** Charge un virement en vérifiant qu'il appartient bien au demandeur. */
  async function loadOwnTransfer(userId: string, transferId: string, mustBeSender: boolean) {
    const transfer = await prisma.transfer.findUnique({
      where: { id: transferId },
      include: {
        fromAccount: { select: { userId: true } },
        toAccount: { select: { userId: true } },
      },
    });
    if (!transfer) return null;
    const isSender = transfer.fromAccount?.userId === userId;
    const isRecipient = transfer.toAccount?.userId === userId;
    if (mustBeSender ? !isSender : !isSender && !isRecipient) return null;
    return Object.assign(transfer, { estEmetteur: isSender });
  }

  /* ── Table des pays de virement ────────────────────────────
     SOURCE UNIQUE. La page ne garde AUCUNE liste de pays en dur : elle peint
     ce que le serveur lui donne. Deux listes jumelles finiraient par diverger,
     et le navigateur se mettrait à proposer un pays que le serveur refuse — ou
     l'inverse. Le canal accompagne chaque pays pour que le formulaire sache
     quels champs montrer, mais c'est toujours le serveur qui tranche à
     l'enregistrement.
     Aucune donnée personnelle ici : une table de pays, servie derrière
     l'authentification client comme le reste de ce contexte. */
  app.get("/api/client/transfer-countries", async () => ({
    pays: PAYS_BENEFICIAIRES,
    canaux: Object.values(CANAUX),
  }));

  // ── Carnet de bénéficiaires ──────────────────────────────
  app.get("/api/client/beneficiaries", async (request) => {
    const beneficiaries = await prisma.beneficiary.findMany({
      where: { userId: request.auth!.sub },
      orderBy: { createdAt: "desc" },
    });
    const now = new Date();
    return beneficiaries.map((b) => beneficiaryView(b, now));
  });

  app.post("/api/client/beneficiaries", async (request, reply) => {
    const parsed = beneficiaryCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const data = parsed.data;
    const userId = request.auth!.sub;

    let accountNumber: string | null = null;
    let iban: string | null = null;
    let bankName: string | null = null;
    /* Coordonnées déduites du pays. Restent nulles pour un bénéficiaire interne
       et pour une saisie d'héritage (sans pays) : voir plus bas. */
    let country: string | null = null;
    let channel: string | null = null;
    let bic: string | null = null;
    let transitNumber: string | null = null;
    let institutionNumber: string | null = null;
    let routingNumber: string | null = null;
    let foreignAccountNumber: string | null = null;

    if (data.kind === "INTERNAL") {
      if (!data.accountNumber) {
        return reply
          .code(400)
          .send({ error: "Numéro de compte OpenBanking requis pour un bénéficiaire interne." });
      }
      const target = await prisma.account.findUnique({
        where: { accountNumber: data.accountNumber },
        select: { id: true },
      });
      if (!target) {
        return reply.code(404).send({ error: "Aucun compte OpenBanking ne porte ce numéro." });
      }
      accountNumber = data.accountNumber;
    } else if (data.country) {
      /* ── Bénéficiaire externe AVEC pays : le canal est déduit ICI ──────
         Le navigateur n'a pas voix au chapitre : il envoie un pays et des
         champs, le serveur décide du canal et refuse tout ce qui ne colle
         pas — routing number dont la clé 3-7-1 est fausse, IBAN dont la clé
         mod-97 ne tombe pas, BIC absent hors SEPA. */
      const controle = validerCoordonnees({
        country: data.country,
        iban: data.iban,
        bic: data.bic,
        bankName: data.bankName,
        transitNumber: data.transitNumber,
        institutionNumber: data.institutionNumber,
        routingNumber: data.routingNumber,
        foreignAccountNumber: data.foreignAccountNumber,
      });
      if (!controle.ok) {
        return reply.code(400).send({ error: controle.erreur, champ: controle.champ });
      }
      country = controle.valeur.country;
      channel = controle.valeur.channel;
      iban = controle.valeur.iban;
      bic = controle.valeur.bic;
      bankName = controle.valeur.bankName;
      transitNumber = controle.valeur.transitNumber;
      institutionNumber = controle.valeur.institutionNumber;
      routingNumber = controle.valeur.routingNumber;
      foreignAccountNumber = controle.valeur.foreignAccountNumber;
    } else {
      /* ── Saisie d'HÉRITAGE : aucun pays reçu ────────────────────────────
         Ce chemin est celui d'avant le virement par pays. Il est conservé
         volontairement : une page laissée ouverte dans un onglet depuis
         hier envoie encore ce corps-là, et lui répondre 400 ferait perdre
         sa saisie à un client qui n'a rien fait de mal. Le carnet obtient
         alors une ligne sans pays ni canal — exactement comme les lignes
         déjà en base, qui restent parfaitement utilisables. */
      if (data.iban) {
        /* LE REFUS ÉTAIT JUSTE, LE MOTIF ÉTAIT FAUX.
           Depuis que le registre contrôle aussi le PAYS et la LONGUEUR,
           isValidIban attrape trois défauts très différents — mais ce message
           n'en nommait qu'un, et le plus rare : la clé de contrôle. Mesuré :
           « GB5299999123459999 » (18 caractères au lieu de 22) et
           « TD6399999123459999999999999 » (pays hors registre) recevaient tous
           deux « clé de contrôle incorrecte », alors que leur clé mod-97 tombe
           JUSTE dans les deux cas. Le client cherchait une faute de frappe qui
           n'existait pas.
           controlerIban rend le motif exact : on le compose, comme le fait déjà
           controlerIbanDuPays pour la saisie AVEC pays. Aucun contrôle n'est
           relâché — seul le texte change. */
        const verdict = controlerIban(data.iban);
        if (!verdict.ok) {
          const message =
            verdict.motif === "LONGUEUR"
              ? `Un IBAN ${nomDuPays(verdict.pays) ?? verdict.pays} compte exactement ` +
                `${verdict.longueurAttendue} caractères ; celui que vous avez saisi en compte ` +
                `${verdict.longueurSaisie}. Recopiez-le depuis le relevé du bénéficiaire — la clé ` +
                `de contrôle, elle, est correcte.`
              : verdict.motif === "PAYS_SANS_IBAN"
                ? `Le pays « ${verdict.pays} » de cet IBAN n'utilise pas l'IBAN, ou sa longueur ne ` +
                  `figure pas au référentiel de la banque. Laissez ce champ vide et indiquez le ` +
                  `NUMÉRO DE COMPTE du bénéficiaire avec le nom de sa banque : le virement part de ` +
                  `la même façon.`
                : verdict.motif === "CLE"
                  ? "IBAN invalide (clé de contrôle incorrecte)."
                  : "Cette saisie n'a pas la forme d'un IBAN : deux lettres de pays, deux chiffres " +
                    "de clé, puis le numéro de compte.";
          return reply.code(400).send({ error: message, champ: "iban" });
        }
        iban = normalizeIban(data.iban);
      }
      bankName = data.bankName ?? null;
      if (!iban && !bankName) {
        return reply.code(400).send({
          error:
            "Un bénéficiaire externe demande un IBAN valide ou, à défaut, les coordonnées bancaires.",
        });
      }
    }

    /* Évite les doublons dans le carnet (même destinataire enregistré deux fois).
       Les coordonnées LOCALES comptent au même titre que l'IBAN : sans elles,
       deux bénéficiaires américains de mêmes routing et compte passeraient tous
       les deux, et le client se retrouverait à choisir à l'aveugle dans sa liste. */
    const duplicate = await prisma.beneficiary.findFirst({
      where: {
        userId,
        ...(accountNumber ? { accountNumber } : {}),
        ...(iban ? { iban } : {}),
        ...(!iban && foreignAccountNumber
          ? {
              foreignAccountNumber,
              ...(routingNumber ? { routingNumber } : {}),
              ...(transitNumber ? { transitNumber, institutionNumber } : {}),
            }
          : {}),
        ...(!accountNumber && !iban && !foreignAccountNumber
          ? { label: data.label, kind: data.kind }
          : {}),
      },
    });
    if (duplicate) {
      return reply.code(409).send({ error: "Ce bénéficiaire figure déjà dans votre carnet." });
    }

    const now = new Date();
    const beneficiary = await prisma.beneficiary.create({
      data: {
        userId,
        label: data.label,
        kind: data.kind,
        accountNumber,
        iban,
        bankName,
        country,
        channel,
        bic,
        transitNumber,
        institutionNumber,
        routingNumber,
        foreignAccountNumber,
        status: "COOLDOWN",
        usableAt: new Date(now.getTime() + COOLDOWN_MS),
      },
    });

    /* Alerte à l'exploitant. L'IBAN n'y figure QUE par ses quatre derniers
       caractères : une coordonnée bancaire complète ne sort pas de la banque.
       ⚠️ MÊME RÈGLE POUR LES COORDONNÉES LOCALES : un routing number ABA suivi
       d'un numéro de compte forme, à lui seul, de quoi émettre un prélèvement
       aux États-Unis. Il part donc masqué, comme l'IBAN. Le pays et le canal,
       eux, ne désignent personne : ils restent en clair. */
    notifierTelegram("beneficiaire_ajoute", "Bénéficiaire ajouté à un carnet", async () => [
      { label: "Client", valeur: await nomClient(userId) },
      { label: "Bénéficiaire", valeur: beneficiary.label },
      { label: "Type", valeur: beneficiary.kind === "INTERNAL" ? "interne" : "externe" },
      { label: "Pays", valeur: nomDuPays(beneficiary.country) },
      { label: "Canal", valeur: libelleCanal(beneficiary.channel) },
      { label: "Compte OpenBanking", valeur: compteMasque(beneficiary.accountNumber) },
      { label: "IBAN", valeur: ibanMasque(beneficiary.iban) },
      { label: "BIC", valeur: beneficiary.bic },
      { label: "Transit (CA)", valeur: coordonneeMasquee(beneficiary.transitNumber) },
      { label: "Routing ABA (US)", valeur: coordonneeMasquee(beneficiary.routingNumber) },
      { label: "Compte étranger", valeur: coordonneeMasquee(beneficiary.foreignAccountNumber) },
      { label: "Banque", valeur: beneficiary.bankName },
      { label: "Utilisable le", valeur: beneficiary.usableAt.toLocaleString("fr-FR") },
    ]);

    return reply.code(201).send({
      ...beneficiaryView(beneficiary, now),
      message:
        "Bénéficiaire enregistré. Par sécurité, il sera utilisable dans 24 h — un administrateur peut le débloquer avant.",
    });
  });

  app.delete("/api/client/beneficiaries/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const beneficiary = await prisma.beneficiary.findFirst({
      where: { id, userId: request.auth!.sub },
    });
    if (!beneficiary) return reply.code(404).send({ error: "Bénéficiaire introuvable" });

    const enCours = await prisma.transfer.count({
      where: { beneficiaryId: id, status: { in: ["PENDING", "BLOCKED"] } },
    });
    if (enCours > 0) {
      return reply.code(409).send({
        error: `Impossible de supprimer : ${enCours} virement(s) en cours utilisent ce bénéficiaire.`,
      });
    }

    await prisma.beneficiary.delete({ where: { id } });
    return reply.send({ message: "Bénéficiaire supprimé" });
  });

  // ── Création d'un virement ───────────────────────────────
  app.post("/api/client/transfers", async (request, reply) => {
    const parsed = transferCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const data = parsed.data;
    const userId = request.auth!.sub;

    const beneficiary = await prisma.beneficiary.findFirst({
      where: { id: data.beneficiaryId, userId },
    });
    if (!beneficiary) return reply.code(404).send({ error: "Bénéficiaire introuvable" });

    if (beneficiary.status === "BLOCKED") {
      return reply.code(403).send({ error: "Ce bénéficiaire a été bloqué par un administrateur." });
    }
    const now = new Date();
    if (!isBeneficiaryUsable(beneficiary, now)) {
      const restant = remainingCooldownMs(beneficiary, now);
      const heures = Math.floor(restant / 3_600_000);
      const minutes = Math.ceil((restant % 3_600_000) / 60_000);
      return reply.code(403).send({
        error: `Ce bénéficiaire n'est pas encore utilisable. Il le sera dans ${heures} h ${minutes} min (le ${beneficiary.usableAt.toLocaleString("fr-FR")}).`,
        disponibleDans: restant,
        usableAt: beneficiary.usableAt,
      });
    }

    /* Compte source : explicite, ou déduit si le client n'a qu'un seul
       compte. Pack 12 — inclut aussi les comptes PARTAGÉS où le titulaire
       est CO_OWNER, ou MANDATAIRE avec canInitiateTransfers=true.
       Deux requêtes parallèles (owned + memberships) plutôt qu'un OR
       Prisma qui forcerait un JOIN plus coûteux. */
    const [owned, memberships] = await Promise.all([
      prisma.account.findMany({ where: { userId }, orderBy: { createdAt: "asc" } }),
      prisma.accountMembership.findMany({
        where: {
          userId,
          revokedAt: null,
          OR: [{ role: "CO_OWNER" }, { role: "MANDATAIRE", canInitiateTransfers: true }],
        },
        include: { account: true },
      }),
    ]);
    const vus = new Set(owned.map((a) => a.id));
    const partages = memberships.filter((m) => !vus.has(m.account.id)).map((m) => m.account);
    const accounts = [...owned, ...partages];
    if (accounts.length === 0) return reply.code(404).send({ error: "Aucun compte disponible" });

    const fromAccount = data.fromAccountId
      ? accounts.find((a) => a.id === data.fromAccountId)
      : accounts.length === 1
        ? accounts[0]
        : undefined;
    if (!fromAccount) {
      return reply.code(data.fromAccountId ? 404 : 400).send({
        error: data.fromAccountId
          ? "Compte source introuvable"
          : "Précisez le compte à débiter (fromAccountId).",
      });
    }
    if (fromAccount.status !== "ACTIVE") {
      /* « BLOQUÉ » ET « CLÔTURÉ » NE SE DISENT PAS PAREIL.
         Chez ce produit, « bloqué » décrit un état TEMPORAIRE et réversible
         (POST /api/admin/accounts/:id/toggle-block) ; la clôture est présentée
         partout ailleurs comme définitive et aucune route ne la défait. Le
         titulaire garde son accès pendant toute la fenêtre entre la clôture du
         compte et celle de la relation : il lisait donc « ce compte est bloqué »
         sur un compte fermé pour de bon, et en concluait qu'un appel à son
         conseiller suffirait. Le refus symétrique du compte DESTINATAIRE, dix
         lignes plus bas, dit déjà « clôturé » : les deux se rejoignent ici. */
      if (fromAccount.status === "CLOSED") {
        const quand = fromAccount.closedAt
          ? ` le ${fromAccount.closedAt.toLocaleDateString("fr-FR")}`
          : "";
        return reply.code(403).send({
          error:
            `Le compte ${fromAccount.accountNumber} a été clôturé${quand} : plus aucun virement ne ` +
            `peut en partir, et cette décision est définitive. Utilisez un compte ouvert. Votre ` +
            `historique et vos relevés restent consultables.`,
        });
      }
      return reply.code(403).send({ error: "Ce compte est bloqué, virement impossible" });
    }

    const amount = new Prisma.Decimal(data.amount);
    if (amount.decimalPlaces() > 2) {
      return reply.code(400).send({ error: "Le montant ne peut pas avoir plus de 2 décimales." });
    }
    if (amount.greaterThan(fromAccount.balance)) {
      return reply.code(400).send({ error: "Solde insuffisant" });
    }

    /* Pack 3 — Champs de programmation / récurrence / instantané.
       Validés dans le schéma ; ici on décide juste si le virement démarre en
       SCHEDULED (futur) ou PENDING (maintenant). La valeur finale de
       `status` est posée dans chaque branche INTERNAL/EXTERNAL plus bas, à
       partir de ce calcul. */
    const nowMs = Date.now();
    const scheduledFor = data.scheduledFor ? new Date(data.scheduledFor) : null;
    const recurringUntil = data.recurringUntil ? new Date(data.recurringUntil) : null;
    if (scheduledFor && recurringUntil && recurringUntil < scheduledFor) {
      return reply.code(400).send({
        error: "La date de fin de récurrence doit être après la première exécution.",
      });
    }
    const estProgramme = !!(scheduledFor && scheduledFor.getTime() > nowMs);
    const statutInitial = estProgramme ? "SCHEDULED" : "PENDING";
    const champsProgrammation = {
      scheduledFor,
      recurringFreq: data.recurringFreq ?? null,
      recurringUntil,
      isInstantRequested: !!data.isInstantRequested,
    };

    if (beneficiary.kind === "INTERNAL") {
      if (!beneficiary.accountNumber) {
        return reply.code(400).send({ error: "Bénéficiaire interne sans numéro de compte." });
      }
      const toAccount = await prisma.account.findUnique({
        where: { accountNumber: beneficiary.accountNumber },
      });
      if (!toAccount) return reply.code(404).send({ error: "Compte destinataire introuvable" });
      /* UN COMPTE CLÔTURÉ NE REÇOIT PLUS RIEN.
         Le contrôle du compte SOURCE (`status !== "ACTIVE"`, plus haut) ne dit
         rien du compte crédité : sans cette ligne, un virement interne pouvait
         remettre de l'argent sur un compte clos, dont la clôture avait
         précisément exigé un solde nul. On vise CLOSED et lui seul : un compte
         BLOCKED continue de recevoir, comme avant ce chantier — le blocage n'a
         jamais empêché les crédits, et ce n'est pas ici qu'on change sa
         définition. Voir routes/closure.ts. */
      if (toAccount.status === "CLOSED") {
        return reply.code(409).send({
          error:
            "Le compte destinataire est clôturé : il ne peut plus recevoir de virement. " +
            "Vérifiez le numéro de compte auprès de son titulaire.",
        });
      }
      if (toAccount.id === fromAccount.id) {
        return reply
          .code(400)
          .send({ error: "Impossible de faire un virement vers le même compte" });
      }
      // Aucune conversion n'est appliquée nulle part dans OpenBanking : débiter 500 EUR
      // pour créditer 500 USD inventerait de la valeur. On refuse le mélange.
      if (toAccount.currency !== fromAccount.currency) {
        return reply.code(400).send({
          error: `Virement impossible entre deux comptes de devises différentes (${fromAccount.currency} → ${toAccount.currency}) : aucune conversion n'est appliquée.`,
        });
      }

      const transfer = await prisma.transfer.create({
        data: {
          kind: "INTERNAL",
          fromAccountId: fromAccount.id,
          toAccountId: toAccount.id,
          beneficiaryId: beneficiary.id,
          beneficiaryName: beneficiary.label,
          amount,
          currency: fromAccount.currency,
          note: data.note,
          status: statutInitial,
          progress: 10,
          ...champsProgrammation,
        },
      });
      /* Une création SCHEDULED ne doit pas alerter immédiatement comme si on
         venait d'ordonner un virement : l'admin n'a rien à faire aujourd'hui.
         Le ticker enverra l'alerte au moment de la promotion PENDING. */
      if (!estProgramme) alerterVirementCree(userId, transfer, fromAccount.accountNumber);
      return reply.code(201).send(clientTransferView(transfer));
    }

    /* Le canal figé sur l'ordre est celui ENREGISTRÉ au carnet. Pour un
       bénéficiaire d'avant le virement par pays (channel null), on retient le
       canal déduit de son IBAN : l'ordre porte ainsi toujours son mode
       d'acheminement, y compris pour un carnet ancien. */
    const canalFige = canalAffiche(beneficiary);

    const transfer = await prisma.transfer.create({
      data: {
        kind: "EXTERNAL",
        fromAccountId: fromAccount.id,
        beneficiaryId: beneficiary.id,
        beneficiaryName: beneficiary.label,
        beneficiaryIban: beneficiary.iban,
        /* Instantané des coordonnées : le bénéficiaire peut être supprimé du
           carnet, l'ordre doit rester lisible et imprimable des années après. */
        beneficiaryCountry: beneficiary.country,
        beneficiaryChannel: canalFige,
        beneficiaryBic: beneficiary.bic,
        beneficiaryBankName: beneficiary.bankName,
        beneficiaryTransitNumber: beneficiary.transitNumber,
        beneficiaryInstitutionNumber: beneficiary.institutionNumber,
        beneficiaryRoutingNumber: beneficiary.routingNumber,
        beneficiaryForeignAccountNumber: beneficiary.foreignAccountNumber,
        amount,
        currency: fromAccount.currency,
        note: data.note,
        status: statutInitial,
        progress: 10,
        ...champsProgrammation,
      },
    });
    if (!estProgramme) alerterVirementCree(userId, transfer, fromAccount.accountNumber);
    return reply.code(201).send(clientTransferView(transfer));
  });

  // ── Suivi (interrogation périodique côté client) ─────────
  app.get("/api/client/transfers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadOwnTransfer(request.auth!.sub, id, false);
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    // Le destinataire d'un virement interne n'a droit qu'à la vue « entrant ».
    return transfer.estEmetteur ? clientTransferView(transfer) : incomingTransferView(transfer);
  });

  // ── Réponse à une demande de code ────────────────────────
  app.post("/api/client/transfers/:id/code", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = codeSubmitSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const transfer = await loadOwnTransfer(request.auth!.sub, id, true);
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    if (isTerminal(transfer.status)) {
      return reply.code(409).send({ error: terminalMessage(transfer.status) });
    }
    if (transfer.requirement !== "CODE") {
      return reply.code(409).send({ error: "Aucun code n'est demandé pour ce virement." });
    }

    const updated = await prisma.transfer.update({
      where: { id },
      data: { codeSubmitted: parsed.data.code, codeSubmittedAt: new Date() },
    });

    // Le client n'apprend JAMAIS ici si le code est correct : seul l'admin vérifie.
    return reply.send({
      message: "Code transmis. Il sera vérifié par un conseiller.",
      transfer: clientTransferView(updated),
    });
  });

  // ── Téléversement du justificatif ────────────────────────
  app.post("/api/client/transfers/:id/document", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadOwnTransfer(request.auth!.sub, id, true);
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    if (isTerminal(transfer.status)) {
      return reply.code(409).send({ error: terminalMessage(transfer.status) });
    }
    if (transfer.requirement !== "DOCUMENT") {
      return reply.code(409).send({ error: "Aucun justificatif n'est demandé pour ce virement." });
    }
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Envoi multipart attendu (champ « file »)." });
    }

    // La limite globale du serveur est à 4 Mo : on la relève explicitement à 5 Mo
    // pour les justificatifs, et on vérifie la troncature (sinon un fichier de
    // 4,5 Mo serait enregistré amputé, sans erreur visible).
    const file = await request.file({ limits: { fileSize: MAX_DOCUMENT_BYTES } }).catch(() => null);
    if (!file) return reply.code(400).send({ error: "Aucun fichier reçu." });

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).` });
    }
    if (file.file.truncated) {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).` });
    }

    /* Type déduit des OCTETS, jamais du `Content-Type` annoncé par le déposant
       (lib/privateFiles.ts). Le fichier est aussi chiffré au repos. */
    let stored: Awaited<ReturnType<typeof storePrivateDocument>>;
    try {
      stored = await storePrivateDocument(buffer);
    } catch (err) {
      if (err instanceof PrivateFileError) return reply.code(400).send({ error: err.message });
      throw err;
    }

    // Un seul justificatif par virement : l'ancien fichier quitte le disque.
    await deletePrivateDocument(transfer.documentPath);

    const updated = await prisma.transfer.update({
      where: { id },
      data: {
        documentPath: stored.storedName,
        /* Nom du client : conservé pour l'AFFICHER, jamais pour nommer un fichier.
           ⚠️ NORMALISÉ AVANT D'ÊTRE ÉCRIT (normaliserNomDepose, lib/privateFiles) :
           il s'affiche dans le back-office là où le conseiller décide d'ouvrir,
           et un caractère bidirectionnel y retournait le nom lu. Même filtre que
           la messagerie et que la pièce du dossier. */
        documentOriginalName: normaliserNomDepose(file.filename).slice(0, 200) || "justificatif",
        documentMimeType: stored.mimeType,
        documentUploadedAt: new Date(),
        documentVerifiedAt: null,
      },
    });

    return reply.code(201).send({
      message: "Justificatif transmis. Il sera examiné par un conseiller.",
      transfer: clientTransferView(updated),
    });
  });

  app.get("/api/client/transfers/:id/document", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadOwnTransfer(request.auth!.sub, id, true);
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    if (!transfer.documentPath) {
      return reply.code(404).send({ error: "Aucun justificatif n'a été téléversé." });
    }
    try {
      const buffer = await readPrivateDocument(transfer.documentPath);
      return sendDocument(reply, transfer, buffer);
    } catch {
      return reply.code(404).send({ error: "Justificatif introuvable sur le serveur." });
    }
  });

  // ── Annulation par le client ─────────────────────────────
  app.post("/api/client/transfers/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadOwnTransfer(request.auth!.sub, id, true);
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    if (transfer.status === "COMPLETED" || transfer.status === "REJECTED") {
      return reply.code(409).send({ error: terminalMessage(transfer.status) });
    }
    if (transfer.status === "CANCELLED") {
      return reply.code(409).send({ error: "Ce virement est déjà annulé." });
    }

    // Garde et écriture dans le MÊME ordre SQL. Sans cela, une annulation lancée
    // pendant la validation finale de l'admin répondait « Virement annulé » à un
    // client dont le compte venait pourtant d'être débité.
    const claim = await prisma.transfer.updateMany({
      where: { id, status: { in: ["PENDING", "BLOCKED"] } },
      data: { status: "CANCELLED", cancelledAt: new Date(), requirement: "NONE" },
    });
    if (claim.count === 0) {
      const now = await prisma.transfer.findUnique({ where: { id }, select: { status: true } });
      return reply.code(409).send({
        error: now
          ? `Ce virement n'est plus annulable : ${terminalMessage(now.status).toLowerCase()}`
          : "Ce virement n'est plus annulable.",
      });
    }

    const updated = await prisma.transfer.findUniqueOrThrow({ where: { id } });
    alerterDecisionVirement(
      "Virement annulé par le client",
      updated,
      () => nomClient(request.auth!.sub),
      [{ label: "Avancement au moment de l'annulation", valeur: `${updated.progress} %` }]
    );
    return reply.send({
      message: "Virement annulé.",
      transfer: clientTransferView(updated),
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Routes ADMIN
// ─────────────────────────────────────────────────────────────

async function adminTransferRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /** Charge un virement et refuse d'emblée toute action sur un dossier clos. */
  async function loadActionable(id: string, reply: FastifyReply) {
    const transfer = await prisma.transfer.findUnique({ where: { id } });
    if (!transfer) {
      reply.code(404).send({ error: "Virement introuvable" });
      return null;
    }
    if (isTerminal(transfer.status)) {
      reply.code(409).send({ error: terminalMessage(transfer.status) });
      return null;
    }
    return transfer;
  }

  // ── Détail complet (vue admin : code inclus) ─────────────
  app.get("/api/admin/transfers/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await prisma.transfer.findUnique({
      where: { id },
      include: {
        fromAccount: { include: { user: { omit: SECRETS_CLIENT } } },
        toAccount: { include: { user: { omit: SECRETS_CLIENT } } },
        beneficiary: true,
      },
    });
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    /* Réponse ENRICHIE, jamais amputée : la fiche admin lit encore tous les
       champs bruts. On ajoute seulement les libellés lisibles (pays, canal),
       pour que la page n'ait pas à tenir une table de traduction jumelle de
       celle du serveur. */
    return {
      ...transfer,
      beneficiaryPaysNom: nomDuPays(transfer.beneficiaryCountry),
      beneficiaryCanalLibelle: libelleCanal(transfer.beneficiaryChannel),
      beneficiary: transfer.beneficiary
        ? {
            ...transfer.beneficiary,
            paysNom: nomDuPays(transfer.beneficiary.country),
            canalLibelle: libelleCanal(canalAffiche(transfer.beneficiary)),
            coordonnees: resumeCoordonnees({
              ...transfer.beneficiary,
              channel: canalAffiche(transfer.beneficiary),
            }),
          }
        : transfer.beneficiary,
    };
  });

  // ── 1. Valider une étape (+25) ───────────────────────────
  app.post("/api/admin/transfers/:id/advance", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    if (transfer.status === "BLOCKED") {
      return reply.code(409).send({
        error: "Ce virement est en attente. Débloquez-le avant de poursuivre la validation.",
      });
    }
    if (transfer.status !== "PENDING") {
      return reply.code(409).send({ error: "Ce virement ne peut plus être validé." });
    }
    if (transfer.requirement !== "NONE") {
      return reply.code(409).send({
        error:
          transfer.requirement === "CODE"
            ? "Un code de validation est réclamé au client : vérifiez-le avant d'avancer."
            : "Un justificatif est réclamé au client : validez-le avant d'avancer.",
        requirement: transfer.requirement,
      });
    }

    const target = nextProgress(transfer.progress);

    if (target < 100) {
      // La garde et l'écriture ne font qu'un seul ordre SQL : deux clics simultanés
      // ne peuvent pas faire sauter deux paliers d'un coup, le second ne trouve plus
      // le virement à l'avancement qu'il avait lu.
      const claim = await prisma.transfer.updateMany({
        where: { id, status: "PENDING", progress: transfer.progress, requirement: "NONE" },
        data: { progress: target },
      });
      if (claim.count === 0) return reply.code(409).send({ error: STATE_CHANGED });

      const updated = await prisma.transfer.findUniqueOrThrow({ where: { id } });
      await logAdminAction(request.auth!.sub, "ADVANCE_TRANSFER", "Transfer", id, {
        de: transfer.progress,
        vers: target,
      });
      alerterDecisionVirement(
        "Étape de validation franchie",
        updated,
        () => nomAdmin(request.auth!.sub),
        [{ label: "Avancement", valeur: `${transfer.progress} % → ${target} %` }]
      );
      return reply.send({ message: `Étape validée : ${target} %`, transfer: updated });
    }

    // ── Palier final : c'est ICI, et nulle part ailleurs, que l'argent bouge.
    //
    // Tout se joue dans UNE transaction qui commence par revendiquer le virement
    // (updateMany conditionnel sur l'état exact qu'on a lu). Si un autre appel — un
    // second clic, une annulation du client, un rejeu réseau — est passé avant, la
    // revendication ne trouve aucune ligne et rien ne bouge. Le mouvement d'argent
    // partage cette transaction : il réussit ou est annulé AVEC la transition d'état,
    // jamais l'un sans l'autre.
    if (!transfer.fromAccountId) {
      return reply.code(400).send({ error: "Virement sans compte source : exécution impossible." });
    }

    const now = new Date();
    let completed: Transfer;
    try {
      completed = await prisma.$transaction(async (tx) => {
        const claim = await tx.transfer.updateMany({
          where: { id, status: "PENDING", progress: transfer.progress, requirement: "NONE" },
          data: {
            progress: 100,
            status: "COMPLETED",
            completedAt: now,
            decidedAt: now,
            decidedById: request.auth!.sub,
          },
        });
        if (claim.count === 0) throw new TransferRuleError(STATE_CHANGED);

        const fresh = await tx.transfer.findUniqueOrThrow({ where: { id } });
        const fromAccount = await tx.account.findUnique({ where: { id: fresh.fromAccountId! } });
        if (!fromAccount) throw new TransferRuleError("Compte source introuvable");
        if (fromAccount.status !== "ACTIVE") {
          throw new TransferRuleError("Le compte source est bloqué : exécution impossible.");
        }
        // La devise du compte a pu changer depuis la demande. Aucune conversion n'est
        // appliquée nulle part : exécuter un virement libellé EUR sur un compte USD
        // inventerait de la valeur, on refuse.
        if (fresh.currency !== fromAccount.currency) {
          throw new TransferRuleError(
            `Le compte source est désormais libellé en ${fromAccount.currency} alors que le virement est en ${fresh.currency}. Aucune conversion n'est appliquée : le virement ne peut pas être exécuté.`
          );
        }
        if (fresh.kind === "INTERNAL") {
          const toAccount = await tx.account.findUnique({ where: { id: fresh.toAccountId! } });
          if (!toAccount) throw new TransferRuleError("Compte destinataire introuvable");
          /* Relu ICI, dans la transaction d'exécution, comme l'est déjà le
             statut du compte SOURCE juste au-dessus : le compte destinataire a
             pu être clôturé entre la demande et la validation, et c'est le
             dernier instant où l'on peut encore refuser de créditer un compte
             clos. Voir routes/closure.ts. */
          if (toAccount.status === "CLOSED") {
            throw new TransferRuleError(
              "Le compte destinataire a été clôturé depuis la demande : il ne peut plus être crédité. Rejetez ce virement, ou faites-le corriger."
            );
          }
          if (fresh.currency !== toAccount.currency) {
            throw new TransferRuleError(
              `Le compte destinataire est libellé en ${toAccount.currency} alors que le virement est en ${fresh.currency}. Aucune conversion n'est appliquée : le virement ne peut pas être exécuté.`
            );
          }
          await executeInternalTransfer(id, tx);
        } else {
          await executeExternalTransfer(id, tx);
        }

        return tx.transfer.findUniqueOrThrow({ where: { id } });
      });
    } catch (err) {
      if (err instanceof TransferRuleError) return reply.code(409).send({ error: err.message });
      if (err instanceof InsufficientFundsError) {
        return reply.code(409).send({
          error:
            "Solde devenu insuffisant au moment de l'exécution. Le virement n'a pas été exécuté.",
        });
      }
      return reply.code(400).send({ error: (err as Error).message });
    }

    await logAdminAction(request.auth!.sub, "COMPLETE_TRANSFER", "Transfer", id, {
      montant: transfer.amount.toString(),
      devise: transfer.currency,
    });
    alerterDecisionVirement(
      "Virement EXÉCUTÉ (100 %)",
      completed,
      () => nomAdmin(request.auth!.sub),
      ["L'argent a été débité : cette opération est définitive."]
    );
    // Le client n'est prévenu QU'ICI, à l'exécution effective. Les paliers
    // intermédiaires (25 / 50 / 75 %) ne déclenchent aucun courrier : un e-mail
    // à chaque étape noierait le client et étalerait son activité bancaire.
    alerterClientVirement("virement_execute", completed);

    /* Pack 3 — RÉCURRENCE : à l'exécution d'un virement récurrent, on crée
       automatiquement la prochaine occurrence SCHEDULED. Le lien de parenté
       (parentTransferId) remonte toute la chaîne au premier virement de la
       série, pour que « 12 passés, 3 à venir » reste lisible. Si la prochaine
       date dépasse recurringUntil, on arrête la série. */
    if (completed.recurringFreq) {
      try {
        const freq = completed.recurringFreq as FrequenceRecurrence;
        const base = completed.scheduledFor ?? completed.completedAt ?? new Date();
        const prochaineDate = prochaineDateRecurrence(base, freq);
        const limite = completed.recurringUntil;
        if (!limite || prochaineDate <= limite) {
          const parentId = completed.parentTransferId ?? completed.id;
          await prisma.transfer.create({
            data: {
              kind: completed.kind,
              fromAccountId: completed.fromAccountId,
              toAccountId: completed.toAccountId,
              beneficiaryId: completed.beneficiaryId,
              beneficiaryName: completed.beneficiaryName,
              beneficiaryIban: completed.beneficiaryIban,
              beneficiaryCountry: completed.beneficiaryCountry,
              beneficiaryChannel: completed.beneficiaryChannel,
              beneficiaryBic: completed.beneficiaryBic,
              beneficiaryBankName: completed.beneficiaryBankName,
              beneficiaryTransitNumber: completed.beneficiaryTransitNumber,
              beneficiaryInstitutionNumber: completed.beneficiaryInstitutionNumber,
              beneficiaryRoutingNumber: completed.beneficiaryRoutingNumber,
              beneficiaryForeignAccountNumber: completed.beneficiaryForeignAccountNumber,
              amount: completed.amount,
              currency: completed.currency,
              note: completed.note,
              status: "SCHEDULED",
              progress: 10,
              scheduledFor: prochaineDate,
              recurringFreq: completed.recurringFreq,
              recurringUntil: completed.recurringUntil,
              parentTransferId: parentId,
              isInstantRequested: false,
            },
          });
        }
      } catch (err) {
        /* On ne casse pas l'exécution déjà réussie du virement actuel pour un
           problème de création de la suite : on loggue et on continue. L'admin
           pourra recréer manuellement la prochaine occurrence si besoin. */
        app.log.error({ err, id }, "Échec création prochaine occurrence récurrente");
      }
    }

    return reply.send({ message: "Virement exécuté (100 %).", transfer: completed });
  });

  // ── 2. Demander un code de validation ────────────────────
  app.post("/api/admin/transfers/:id/request-code", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    const code = generateValidationCode();
    const updated = await prisma.transfer.update({
      where: { id },
      data: {
        requirement: "CODE",
        validationCode: code,
        codeRequestedAt: new Date(),
        codeSubmitted: null,
        codeSubmittedAt: null,
        codeVerifiedAt: null,
      },
    });
    await logAdminAction(request.auth!.sub, "REQUEST_TRANSFER_CODE", "Transfer", id);

    // Le code n'est révélé qu'à l'admin, qui le communique au client hors application.
    return reply.send({
      message: "Code généré. Communiquez-le au client, puis vérifiez sa saisie.",
      code,
      transfer: updated,
    });
  });

  // ── Vérification du code saisi par le client ─────────────
  app.post("/api/admin/transfers/:id/verify-code", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    if (transfer.requirement !== "CODE" || !transfer.validationCode) {
      return reply.code(409).send({ error: "Aucun code n'a été demandé pour ce virement." });
    }
    if (!transfer.codeSubmitted) {
      return reply.code(400).send({ error: "Le client n'a pas encore saisi de code." });
    }

    const attendu = transfer.validationCode.trim().toUpperCase();
    const recu = transfer.codeSubmitted.trim().toUpperCase();
    if (attendu !== recu) {
      await logAdminAction(request.auth!.sub, "VERIFY_TRANSFER_CODE_FAILED", "Transfer", id);
      return reply.code(400).send({
        error: "Code incorrect. Le virement reste bloqué sur cette demande.",
        requirement: "CODE",
      });
    }

    const updated = await prisma.transfer.update({
      where: { id },
      data: { codeVerifiedAt: new Date(), requirement: "NONE" },
    });
    await logAdminAction(request.auth!.sub, "VERIFY_TRANSFER_CODE", "Transfer", id);
    return reply.send({
      message: "Code vérifié. Vous pouvez poursuivre la validation.",
      transfer: updated,
    });
  });

  // ── 3. Demander un justificatif ──────────────────────────
  app.post("/api/admin/transfers/:id/request-document", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    // Une nouvelle demande repart de zéro : l'ancienne pièce quitte le disque.
    await deletePrivateDocument(transfer.documentPath);

    const updated = await prisma.transfer.update({
      where: { id },
      data: {
        requirement: "DOCUMENT",
        documentRequestedAt: new Date(),
        documentPath: null,
        documentOriginalName: null,
        documentMimeType: null,
        documentUploadedAt: null,
        documentVerifiedAt: null,
      },
    });
    await logAdminAction(request.auth!.sub, "REQUEST_TRANSFER_DOCUMENT", "Transfer", id);
    return reply.send({ message: "Justificatif demandé au client.", transfer: updated });
  });

  app.get("/api/admin/transfers/:id/document", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await prisma.transfer.findUnique({ where: { id } });
    if (!transfer) return reply.code(404).send({ error: "Virement introuvable" });
    if (!transfer.documentPath) {
      return reply.code(404).send({ error: "Aucun justificatif n'a été téléversé." });
    }
    try {
      const buffer = await readPrivateDocument(transfer.documentPath);
      await logAdminAction(request.auth!.sub, "DOWNLOAD_TRANSFER_DOCUMENT", "Transfer", id);
      return sendDocument(reply, transfer, buffer);
    } catch {
      return reply.code(404).send({ error: "Justificatif introuvable sur le serveur." });
    }
  });

  app.post("/api/admin/transfers/:id/verify-document", async (request, reply) => {
    const { id } = request.params as { id: string };
    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    if (transfer.requirement !== "DOCUMENT") {
      return reply
        .code(409)
        .send({ error: "Aucun justificatif n'a été demandé pour ce virement." });
    }
    if (!transfer.documentPath) {
      return reply.code(400).send({ error: "Le client n'a pas encore téléversé de justificatif." });
    }

    const updated = await prisma.transfer.update({
      where: { id },
      data: { documentVerifiedAt: new Date(), requirement: "NONE" },
    });
    await logAdminAction(request.auth!.sub, "VERIFY_TRANSFER_DOCUMENT", "Transfer", id);
    return reply.send({
      message: "Justificatif validé. Vous pouvez poursuivre la validation.",
      transfer: updated,
    });
  });

  // ── 4. Mettre en attente ─────────────────────────────────
  app.post("/api/admin/transfers/:id/hold", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Un message explicatif est obligatoire pour mettre un virement en attente.",
      });
    }

    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;
    if (transfer.status === "BLOCKED") {
      return reply.code(409).send({ error: "Ce virement est déjà en attente." });
    }

    const claim = await prisma.transfer.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "BLOCKED", decisionNote: parsed.data.reason },
    });
    if (claim.count === 0) return reply.code(409).send({ error: STATE_CHANGED });

    const updated = await prisma.transfer.findUniqueOrThrow({ where: { id } });
    await logAdminAction(request.auth!.sub, "HOLD_TRANSFER", "Transfer", id, {
      reason: parsed.data.reason,
    });
    alerterDecisionVirement("Virement mis en attente", updated, () => nomAdmin(request.auth!.sub), [
      { label: "Motif communiqué au client", valeur: parsed.data.reason },
    ]);
    return reply.send({ message: "Virement mis en attente.", transfer: updated });
  });

  // ── 5. Rejeter (définitif) ───────────────────────────────
  // Vit ici, et non dans admin.ts, pour partager la garde `loadActionable` : un
  // virement déjà exécuté, rejeté ou ANNULÉ PAR LE CLIENT n'accepte plus de décision.
  app.post("/api/admin/transfers/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Un message explicatif est obligatoire pour rejeter un virement." });
    }

    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    const now = new Date();
    const claim = await prisma.transfer.updateMany({
      where: { id, status: { in: ["PENDING", "BLOCKED"] } },
      data: {
        status: "REJECTED",
        decidedAt: now,
        decidedById: request.auth!.sub,
        requirement: "NONE",
        decisionNote: parsed.data.reason,
      },
    });
    if (claim.count === 0) return reply.code(409).send({ error: STATE_CHANGED });

    const updated = await prisma.transfer.findUniqueOrThrow({ where: { id } });
    await logAdminAction(request.auth!.sub, "REJECT_TRANSFER", "Transfer", id, {
      reason: parsed.data.reason,
    });
    alerterDecisionVirement("Virement REJETÉ", updated, () => nomAdmin(request.auth!.sub), [
      { label: "Motif communiqué au client", valeur: parsed.data.reason },
    ]);
    // Le motif est repris tel quel dans le courrier : il est ÉCHAPPÉ à la
    // substitution (lib/mailer, substituerHtml), il ne peut donc pas injecter
    // de balise dans le message reçu par le client.
    alerterClientVirement("virement_rejete", updated, { motif: parsed.data.reason });
    return reply.send({ message: "Virement rejeté", transfer: updated });
  });

  // ── 6. Annuler (distinct du rejet) ───────────────────────
  app.post("/api/admin/transfers/:id/cancel", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = optionalReasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const transfer = await loadActionable(id, reply);
    if (!transfer) return reply;

    const now = new Date();
    const claim = await prisma.transfer.updateMany({
      where: { id, status: { in: ["PENDING", "BLOCKED"] } },
      data: {
        status: "CANCELLED",
        cancelledAt: now,
        decidedAt: now,
        decidedById: request.auth!.sub,
        requirement: "NONE",
        decisionNote: parsed.data.reason ?? transfer.decisionNote,
      },
    });
    if (claim.count === 0) return reply.code(409).send({ error: STATE_CHANGED });

    const updated = await prisma.transfer.findUniqueOrThrow({ where: { id } });
    await logAdminAction(request.auth!.sub, "CANCEL_TRANSFER", "Transfer", id, {
      reason: parsed.data.reason,
    });
    alerterDecisionVirement(
      "Virement annulé par un administrateur",
      updated,
      () => nomAdmin(request.auth!.sub),
      [{ label: "Motif", valeur: parsed.data.reason }]
    );
    return reply.send({ message: "Virement annulé.", transfer: updated });
  });

  // ── Carnets de bénéficiaires (tous clients) ──────────────
  app.get("/api/admin/beneficiaries", async (request) => {
    // `userId` permet d'afficher le carnet d'un seul client depuis sa fiche.
    const { status, userId } = request.query as { status?: string; userId?: string };
    const perimetre = await scopeWhereUser(request);
    const beneficiaries = await prisma.beneficiary.findMany({
      where: {
        ...(status ? { status: status as never } : {}),
        ...(userId ? { userId } : {}),
        user: perimetre,
      },
      include: { user: { omit: SECRETS_CLIENT } },
      orderBy: { createdAt: "desc" },
      take: 300,
    });
    const now = new Date();
    return beneficiaries.map((b) => ({
      ...beneficiaryView(b, now),
      userId: b.userId,
      user: b.user,
      approvedById: b.approvedById,
    }));
  });

  app.post("/api/admin/beneficiaries/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const beneficiary = await prisma.beneficiary.findUnique({ where: { id } });
    if (!beneficiary) return reply.code(404).send({ error: "Bénéficiaire introuvable" });
    if (beneficiary.status === "ACTIVE") {
      return reply.code(409).send({ error: "Ce bénéficiaire est déjà actif." });
    }

    const updated = await prisma.beneficiary.update({
      where: { id },
      data: { status: "ACTIVE", approvedAt: new Date(), approvedById: request.auth!.sub },
    });
    await logAdminAction(request.auth!.sub, "APPROVE_BENEFICIARY", "Beneficiary", id);
    notifierTelegram(
      "beneficiaire_ajoute",
      "Bénéficiaire débloqué par un administrateur",
      async () => [
        { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
        { label: "Client", valeur: await nomClient(updated.userId) },
        { label: "Bénéficiaire", valeur: updated.label },
        "Le gel de 24 h est levé : il est utilisable immédiatement.",
      ]
    );
    return reply.send({
      message: "Bénéficiaire débloqué : il est utilisable immédiatement.",
      beneficiary: beneficiaryView(updated),
    });
  });

  app.post("/api/admin/beneficiaries/:id/block", async (request, reply) => {
    const { id } = request.params as { id: string };
    const beneficiary = await prisma.beneficiary.findUnique({ where: { id } });
    if (!beneficiary) return reply.code(404).send({ error: "Bénéficiaire introuvable" });
    if (beneficiary.status === "BLOCKED") {
      return reply.code(409).send({ error: "Ce bénéficiaire est déjà bloqué." });
    }

    const updated = await prisma.beneficiary.update({ where: { id }, data: { status: "BLOCKED" } });
    await logAdminAction(request.auth!.sub, "BLOCK_BENEFICIARY", "Beneficiary", id);
    notifierTelegram(
      "beneficiaire_ajoute",
      "Bénéficiaire bloqué par un administrateur",
      async () => [
        { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
        { label: "Client", valeur: await nomClient(updated.userId) },
        { label: "Bénéficiaire", valeur: updated.label },
        "Plus aucun virement ne peut le viser.",
      ]
    );
    return reply.send({
      message: "Bénéficiaire bloqué : plus aucun virement ne peut le viser.",
      beneficiary: beneficiaryView(updated),
    });
  });
}

// ─────────────────────────────────────────────────────────────

export async function transferRoutes(app: FastifyInstance) {
  // Deux contextes encapsulés : chacun porte son propre garde d'authentification.
  await app.register(clientTransferRoutes);
  await app.register(adminTransferRoutes);
}
