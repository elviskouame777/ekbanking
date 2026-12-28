import crypto from "node:crypto";
import zlib from "node:zlib";
import { prisma } from "./prisma.js";
import { encryptSecret, decryptSecret } from "./crypto.js";
import {
  readPrivateDocument,
  restorePrivateDocument,
  deletePrivateDocument,
} from "./privateFiles.js";

/**
 * DÉMÉNAGEMENT DES CLIENTS D'UNE BANQUE vers une autre installation.
 *
 * L'export réunit dans un seul fichier les clients d'une banque avec leurs
 * comptes, écritures, virements, cartes, bénéficiaires, budgets, messages et
 * pièces déposées. L'import les recrée dans la banque choisie.
 *
 * NE VOYAGENT PAS : les administrateurs, le journal d'audit, les réglages du
 * site. Les mentions « décidé par tel administrateur » sont vidées à l'export.
 *
 * LES SECRETS. Numéros de carte, CVV, secret 2FA et pièces sont chiffrés avec
 * des clés propres à chaque installation : ils sont déchiffrés à l'export puis
 * rechiffrés avec les clés de destination. Le fichier les contient donc en
 * clair à l'intérieur, d'où son chiffrement par mot de passe (AES-256-GCM).
 */

const MARQUE = Buffer.from("OBX1", "ascii");
const TAILLE_SEL = 16;
const TAILLE_IV = 12;
const TAILLE_SCEAU = 16;
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

export class ArchiveError extends Error {}

type Ligne = Record<string, any>;

const TABLES = [
  "users",
  "accounts",
  "memberships",
  "categories",
  "categoryRules",
  "monthlyBudgets",
  "beneficiaries",
  "transfers",
  "ledgerEntries",
  "cards",
  "documents",
  "conversations",
  "messages",
  "notifications",
  "alerts",
  "alertDismissals",
] as const;

export type Archive = {
  format: "openbanking-banque";
  version: 1;
  exporteLe: string;
  origine: string;
  /** Ce que l'installation d'origine n'a pas pu lire, donc ce qui ne voyage pas. */
  manques?: { pieces: number; cartes: number };
  /** Contenu des pièces, en base64, sous leur nom de stockage. */
  fichiers: Record<string, string>;
} & Record<(typeof TABLES)[number], Ligne[]>;

export interface Resume {
  clients: number;
  comptes: number;
  ecritures: number;
  virements: number;
  cartes: number;
  messages: number;
  pieces: number;
  piecesManquantes: number;
  cartesIllisibles: number;
}

function resumer(a: Archive): Resume {
  return {
    clients: a.users.length,
    comptes: a.accounts.length,
    ecritures: a.ledgerEntries.length,
    virements: a.transfers.length,
    cartes: a.cards.length,
    messages: a.messages.length,
    pieces: Object.keys(a.fichiers).length,
    piecesManquantes: Number(a.manques?.pieces) || 0,
    cartesIllisibles: Number(a.manques?.cartes) || 0,
  };
}

/** Une référence qui sort du périmètre exporté est vidée. */
const dans = (ensemble: Set<string>, id: string | null) => (id && ensemble.has(id) ? id : null);
const ids = (lignes: Ligne[]) => new Set<string>(lignes.map((l) => l.id));

/** `bankId` null : la banque principale (clients rattachés à aucune banque). */
export async function composerArchive(
  bankId: string | null,
  origine: string
): Promise<{ archive: Archive; resume: Resume }> {
  const users = await prisma.user.findMany({ where: { bankId }, orderBy: { createdAt: "asc" } });
  const userId = { in: users.map((u) => u.id) };
  const accounts = await prisma.account.findMany({ where: { userId } });
  const accountId = { in: accounts.map((a) => a.id) };

  const [
    memberships,
    categories,
    categoryRules,
    monthlyBudgets,
    beneficiaries,
    transfers,
    ledgerEntries,
    cards,
    documents,
    conversations,
    messages,
    notifications,
    alerts,
    alertDismissals,
  ] = await prisma.$transaction(
    [
      prisma.accountMembership.findMany({ where: { accountId, userId } }),
      prisma.category.findMany({ where: { userId } }),
      prisma.categoryRule.findMany({ where: { userId } }),
      prisma.monthlyBudget.findMany({ where: { userId } }),
      prisma.beneficiary.findMany({ where: { userId } }),
      prisma.transfer.findMany({
        where: { OR: [{ fromAccountId: accountId }, { toAccountId: accountId }] },
        orderBy: { requestedAt: "asc" },
      }),
      prisma.ledgerEntry.findMany({ where: { accountId }, orderBy: { createdAt: "asc" } }),
      prisma.card.findMany({ where: { accountId } }),
      prisma.clientDocument.findMany({ where: { userId } }),
      prisma.conversation.findMany({ where: { userId } }),
      prisma.message.findMany({ where: { conversation: { userId } }, orderBy: { seq: "asc" } }),
      prisma.notification.findMany({ where: { userId } }),
      prisma.clientAlert.findMany({ where: { targetUserId: userId } }),
      prisma.clientAlertDismissal.findMany({ where: { userId, alert: { targetUserId: userId } } }),
    ],
    { isolationLevel: "RepeatableRead" }
  );

  const lesUsers = ids(users);
  const lesComptes = ids(accounts);
  const lesVirements = ids(transfers);
  const lesBeneficiaires = ids(beneficiaries);
  const lesCategories = ids(categories);
  const lesCartes = ids(cards);

  const archive: Archive = {
    format: "openbanking-banque",
    version: 1,
    exporteLe: new Date().toISOString(),
    origine,
    fichiers: {},
    users: users.map(({ totpSecretEncrypted, bankId: _banque, ...u }) => {
      const totpSecret = decryptSecret(totpSecretEncrypted);
      return {
        ...u,
        totpSecret,
        // Un secret illisible laisserait le client bloqué devant sa 2FA : elle est à refaire.
        totpEnabledAt: totpSecret ? u.totpEnabledAt : null,
        verificationTokenHash: null,
        verificationExpiresAt: null,
        decidedById: null,
        closedByAdminId: null,
        referredByUserId: dans(lesUsers, u.referredByUserId),
      };
    }),
    accounts: accounts.map((a) => ({ ...a, closedByAdminId: null })),
    memberships: memberships.map((m) => ({ ...m, addedByAdminId: null })),
    categories,
    categoryRules,
    monthlyBudgets,
    beneficiaries: beneficiaries.map((b) => ({ ...b, approvedById: null })),
    transfers: transfers.map((t) => ({
      ...t,
      fromAccountId: dans(lesComptes, t.fromAccountId),
      toAccountId: dans(lesComptes, t.toAccountId),
      beneficiaryId: dans(lesBeneficiaires, t.beneficiaryId),
      parentTransferId: dans(lesVirements, t.parentTransferId),
      decidedById: null,
    })),
    ledgerEntries: ledgerEntries.map((e) => ({
      ...e,
      transferId: dans(lesVirements, e.transferId),
      categoryId: dans(lesCategories, e.categoryId),
    })),
    cards: cards.map(({ panEncrypted, cvvEncrypted, ...c }) => ({
      ...c,
      pan: decryptSecret(panEncrypted),
      cvv: decryptSecret(cvvEncrypted),
      decidedById: null,
      replacedById: dans(lesCartes, c.replacedById),
      parentAccountId: dans(lesComptes, c.parentAccountId),
    })),
    documents: documents.map((d) => ({ ...d, reviewedById: null })),
    conversations,
    messages: messages.map((m) => ({ ...m, senderAdminId: null })),
    notifications,
    alerts: alerts.map((a) => ({ ...a, createdById: null, deactivatedById: null })),
    alertDismissals,
  };

  const noms = [
    ...documents.map((d) => d.storedName),
    ...transfers.map((t) => t.documentPath),
    ...messages.map((m) => m.attachmentStoredName),
  ].filter((n): n is string => !!n);
  let piecesManquantes = 0;
  for (const nom of new Set(noms)) {
    try {
      archive.fichiers[nom] = (await readPrivateDocument(nom)).toString("base64");
    } catch {
      piecesManquantes++;
    }
  }

  archive.manques = {
    pieces: piecesManquantes,
    // Un numéro chiffré avec une autre clé que celle d'ici : il ne sera pas repris.
    cartes: cards.filter((c) => c.panEncrypted && !decryptSecret(c.panEncrypted)).length,
  };

  return { archive, resume: resumer(archive) };
}

/* ─────────────────────── LE FICHIER PROTÉGÉ ─────────────────────── */

const cleDe = (motDePasse: string, sel: Buffer) => crypto.scryptSync(motDePasse, sel, 32);

export function scellerArchive(archive: Archive, motDePasse: string): Buffer {
  const sel = crypto.randomBytes(TAILLE_SEL);
  const iv = crypto.randomBytes(TAILLE_IV);
  const chiffreur = crypto.createCipheriv("aes-256-gcm", cleDe(motDePasse, sel), iv);
  const clair = zlib.gzipSync(Buffer.from(JSON.stringify(archive), "utf8"));
  const corps = Buffer.concat([chiffreur.update(clair), chiffreur.final()]);
  return Buffer.concat([MARQUE, sel, iv, chiffreur.getAuthTag(), corps]);
}

export function ouvrirArchive(fichier: Buffer, motDePasse: string): Archive {
  const debut = MARQUE.length;
  const enTete = debut + TAILLE_SEL + TAILLE_IV + TAILLE_SCEAU;
  if (fichier.length <= enTete || !fichier.subarray(0, debut).equals(MARQUE)) {
    throw new ArchiveError("Ce fichier n'est pas un export OpenBanking.");
  }
  const sel = fichier.subarray(debut, debut + TAILLE_SEL);
  const iv = fichier.subarray(debut + TAILLE_SEL, debut + TAILLE_SEL + TAILLE_IV);
  const sceau = fichier.subarray(enTete - TAILLE_SCEAU, enTete);
  let archive: Archive;
  try {
    const dechiffreur = crypto.createDecipheriv("aes-256-gcm", cleDe(motDePasse, sel), iv);
    dechiffreur.setAuthTag(sceau);
    const clair = Buffer.concat([
      dechiffreur.update(fichier.subarray(enTete)),
      dechiffreur.final(),
    ]);
    archive = JSON.parse(
      zlib.gunzipSync(clair, { maxOutputLength: 4 * MAX_ARCHIVE_BYTES }).toString("utf8")
    );
  } catch {
    throw new ArchiveError("Mot de passe incorrect, ou fichier abîmé.");
  }
  if (
    archive?.format !== "openbanking-banque" ||
    archive.version !== 1 ||
    typeof archive.fichiers !== "object" ||
    !TABLES.every((t) => Array.isArray(archive[t]))
  ) {
    throw new ArchiveError("Ce fichier vient d'une version que cette installation ne lit pas.");
  }
  return archive;
}

/* ─────────────────────────── L'IMPORT ─────────────────────────── */

const quelques = (valeurs: string[]) =>
  valeurs.slice(0, 3).join(", ") + (valeurs.length > 3 ? ", …" : "");
const valeurs = (lignes: Ligne[], champ: string): string[] =>
  lignes.map((l) => l[champ]).filter((v): v is string => typeof v === "string" && v !== "");

/** Qui renvoie à quoi d'une table du fichier à l'autre : [table, champ, table visée]. */
const LIENS: [(typeof TABLES)[number], string, (typeof TABLES)[number]][] = [
  ["users", "referredByUserId", "users"],
  ["accounts", "userId", "users"],
  ["memberships", "accountId", "accounts"],
  ["memberships", "userId", "users"],
  ["categories", "userId", "users"],
  ["categoryRules", "userId", "users"],
  ["categoryRules", "categoryId", "categories"],
  ["monthlyBudgets", "userId", "users"],
  ["monthlyBudgets", "categoryId", "categories"],
  ["beneficiaries", "userId", "users"],
  ["transfers", "fromAccountId", "accounts"],
  ["transfers", "toAccountId", "accounts"],
  ["transfers", "beneficiaryId", "beneficiaries"],
  ["transfers", "parentTransferId", "transfers"],
  ["ledgerEntries", "accountId", "accounts"],
  ["ledgerEntries", "transferId", "transfers"],
  ["ledgerEntries", "categoryId", "categories"],
  ["cards", "accountId", "accounts"],
  ["cards", "parentAccountId", "accounts"],
  ["cards", "replacedById", "cards"],
  ["documents", "userId", "users"],
  ["conversations", "userId", "users"],
  ["messages", "conversationId", "conversations"],
  ["notifications", "userId", "users"],
  ["alerts", "targetUserId", "users"],
  ["alertDismissals", "alertId", "alerts"],
  ["alertDismissals", "userId", "users"],
];

/**
 * Un fichier ne rattache ses lignes qu'à ce qu'il apporte lui-même. Sans ce
 * contrôle, un fichier fabriqué pourrait ajouter des écritures, des cartes ou
 * des messages sur des comptes déjà présents ici.
 */
function refuserLesLiensExterieurs(a: Archive): void {
  const connus = new Map(TABLES.map((t) => [t, ids(a[t])]));
  for (const [table, champ, cible] of LIENS) {
    if (a[table].some((ligne) => ligne[champ] != null && !connus.get(cible)!.has(ligne[champ]))) {
      throw new ArchiveError(
        "Ce fichier renvoie à des données qu'il ne contient pas. Rien n'a été importé."
      );
    }
  }
}

/** Rien n'est écrasé : au moindre doublon, l'import est refusé en entier. */
async function refuserLesDoublons(a: Archive): Promise<void> {
  const [clients, comptes] = await Promise.all([
    prisma.user.findMany({
      where: {
        OR: [
          { id: { in: valeurs(a.users, "id") } },
          { email: { in: valeurs(a.users, "email") } },
          { customerNumber: { in: valeurs(a.users, "customerNumber") } },
        ],
      },
      select: { email: true },
    }),
    prisma.account.findMany({
      where: {
        OR: [
          { accountNumber: { in: valeurs(a.accounts, "accountNumber") } },
          { iban: { in: valeurs(a.accounts, "iban") } },
        ],
      },
      select: { accountNumber: true },
    }),
  ]);
  if (clients.length) {
    throw new ArchiveError(
      `${clients.length} client(s) existent déjà ici (${quelques(clients.map((c) => c.email))}). ` +
        "Rien n'a été importé."
    );
  }
  if (comptes.length) {
    throw new ArchiveError(
      `${comptes.length} numéro(s) de compte sont déjà pris ici ` +
        `(${quelques(comptes.map((c) => c.accountNumber))}). Rien n'a été importé.`
    );
  }
}

export async function importerArchive(bankId: string | null, a: Archive): Promise<Resume> {
  refuserLesLiensExterieurs(a);
  await refuserLesDoublons(a);

  const parrainages = new Set(
    (
      await prisma.user.findMany({
        where: { referralCode: { in: valeurs(a.users, "referralCode") } },
        select: { referralCode: true },
      })
    ).map((u) => u.referralCode)
  );

  const poses: string[] = [];
  try {
    for (const [nom, contenu] of Object.entries(a.fichiers)) {
      if (await restorePrivateDocument(nom, Buffer.from(contenu, "base64"))) poses.push(nom);
    }

    await prisma.$transaction(
      async (tx) => {
        const creer = async (
          modele: { createMany: (args: any) => Promise<unknown> },
          data: Ligne[]
        ) => {
          if (data.length) await modele.createMany({ data });
        };
        await creer(
          tx.user,
          a.users.map(({ totpSecret, ...u }) => ({
            ...u,
            bankId,
            referralCode: parrainages.has(u.referralCode) ? null : u.referralCode,
            totpSecretEncrypted: totpSecret ? encryptSecret(totpSecret) : null,
            decidedById: null,
          }))
        );
        await creer(tx.account, a.accounts);
        await creer(tx.accountMembership, a.memberships);
        await creer(tx.category, a.categories);
        await creer(tx.categoryRule, a.categoryRules);
        await creer(tx.monthlyBudget, a.monthlyBudgets);
        await creer(
          tx.beneficiary,
          a.beneficiaries.map((b) => ({ ...b, approvedById: null }))
        );
        // Les liens d'un virement ou d'une carte vers une ligne sœur sont posés après coup.
        await creer(
          tx.transfer,
          a.transfers.map((t) => ({ ...t, parentTransferId: null, decidedById: null }))
        );
        for (const t of a.transfers.filter((t) => t.parentTransferId)) {
          await tx.transfer.update({
            where: { id: t.id },
            data: { parentTransferId: t.parentTransferId },
          });
        }
        await creer(tx.ledgerEntry, a.ledgerEntries);
        await creer(
          tx.card,
          a.cards.map(({ pan, cvv, ...c }) => ({
            ...c,
            replacedById: null,
            decidedById: null,
            panEncrypted: pan ? encryptSecret(pan) : null,
            cvvEncrypted: cvv ? encryptSecret(cvv) : null,
          }))
        );
        for (const c of a.cards.filter((c) => c.replacedById)) {
          await tx.card.update({ where: { id: c.id }, data: { replacedById: c.replacedById } });
        }
        await creer(
          tx.clientDocument,
          a.documents.map((d) => ({ ...d, reviewedById: null }))
        );
        await creer(tx.conversation, a.conversations);
        await creer(
          tx.message,
          a.messages.map((m) => ({ ...m, senderAdminId: null }))
        );
        await creer(tx.notification, a.notifications);
        await creer(tx.clientAlert, a.alerts);
        await creer(tx.clientAlertDismissal, a.alertDismissals);
      },
      { timeout: 120_000, maxWait: 10_000 }
    );
  } catch (erreur) {
    await Promise.all(poses.map((nom) => deletePrivateDocument(nom)));
    throw erreur;
  }

  return resumer(a);
}
