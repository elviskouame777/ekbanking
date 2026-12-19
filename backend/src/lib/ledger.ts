import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

export class InsufficientFundsError extends Error {
  constructor(accountId: string) {
    super(`Solde insuffisant sur le compte ${accountId}`);
    this.name = "InsufficientFundsError";
  }
}

export type Tx = Prisma.TransactionClient;

/**
 * Verrou de ligne sur un compte (SELECT … FOR UPDATE).
 *
 * SANS lui, le couple « lire le solde puis écrire le nouveau » n'est pas atomique :
 * en READ COMMITTED (défaut Postgres), deux exécutions simultanées lisent le MÊME
 * solde de départ et la seconde écriture écrase la première — un débit disparaît
 * pendant que les deux crédits s'appliquent, c'est-à-dire de la monnaie créée.
 * Le verrou sérialise les concurrents sur la ligne jusqu'à la fin de la transaction.
 */
async function lockAccount(tx: Tx, accountId: string) {
  await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${accountId} FOR UPDATE`;
}

/**
 * Verrouille plusieurs comptes dans un ordre déterministe (identifiant croissant).
 * Deux virements croisés A→B et B→A qui verrouilleraient « source puis destination »
 * s'attendraient mutuellement : l'ordre commun supprime ce blocage.
 *
 * EXPORTÉE pour un seul appelant hors de ce fichier : la suppression d'un virement
 * exécuté (routes/adminTransferDeletion.ts), qui doit retirer DEUX écritures sur
 * DEUX comptes et rejouer les DEUX chaînes dans UNE SEULE transaction. Elle ne peut
 * donc pas passer par deleteLedgerEntry(), qui ouvre sa propre transaction par appel
 * — deux appels laisseraient entre eux un instant où l'émetteur est remonté et le
 * destinataire pas encore débité. Le verrou doit rester posé du premier calcul de
 * solde jusqu'au dernier rejeu, et c'est CET ordre-ci, commun à tout le fichier,
 * qui doit être utilisé : en poser un autre rouvrirait le risque d'interblocage.
 */
export async function lockAccounts(tx: Tx, accountIds: string[]) {
  const uniques = [...new Set(accountIds)].sort();
  for (const id of uniques) await lockAccount(tx, id);
}

/**
 * Pack 4 — Auto-catégorisation : cherche parmi les règles du titulaire du
 * compte une qui matche le keyword dans la `note`. Renvoie l'id de catégorie
 * ou null. Tolérant : si aucune règle, aucune note, ou matching impossible,
 * on renvoie null sans jamais faire échouer l'écriture du grand livre.
 *
 * Requête : UNE seule par entrée écrite — négligeable face au mouvement de
 * fonds déjà en cours dans la même transaction. La table CategoryRule est
 * indexée sur userId et le volume typique est très petit par titulaire.
 */
async function trouverCategorieAuto(
  tx: Tx,
  accountId: string,
  type: "DEBIT" | "CREDIT",
  note: string | undefined
): Promise<string | null> {
  if (!note) return null;
  try {
    const account = await tx.account.findUnique({
      where: { id: accountId },
      select: { userId: true },
    });
    if (!account) return null;
    const noteLc = note.toLowerCase();
    const rules = await tx.categoryRule.findMany({
      where: { userId: account.userId },
      select: {
        keyword: true,
        categoryId: true,
        category: { select: { kind: true } },
      },
    });
    /* Un débit ne se classe pas en catégorie de revenu, et inversement :
       éviter qu'une règle « virement » classe un paiement en catégorie
       « Salaire » juste parce que le mot apparaît dans la note. */
    const kindAttendu = type === "DEBIT" ? "EXPENSE" : "INCOME";
    const match = rules.find(
      (r) => r.category.kind === kindAttendu && noteLc.includes(r.keyword)
    );
    return match?.categoryId ?? null;
  } catch {
    return null;
  }
}

async function debitAccount(
  tx: Tx,
  accountId: string,
  amount: Prisma.Decimal.Value,
  opts: { transferId?: string; note?: string }
) {
  await lockAccount(tx, accountId);
  const account = await tx.account.findUniqueOrThrow({ where: { id: accountId } });
  const nextBalance = account.balance.minus(amount);
  if (nextBalance.isNegative()) throw new InsufficientFundsError(accountId);

  await tx.account.update({ where: { id: accountId }, data: { balance: nextBalance } });
  const categoryId = await trouverCategorieAuto(tx, accountId, "DEBIT", opts.note);
  await tx.ledgerEntry.create({
    data: {
      accountId,
      transferId: opts.transferId,
      type: "DEBIT",
      amount,
      balanceAfter: nextBalance,
      note: opts.note,
      categoryId,
    },
  });
}

async function creditAccount(
  tx: Tx,
  accountId: string,
  amount: Prisma.Decimal.Value,
  opts: { transferId?: string; note?: string }
) {
  await lockAccount(tx, accountId);
  const account = await tx.account.findUniqueOrThrow({ where: { id: accountId } });
  const nextBalance = account.balance.plus(amount);

  await tx.account.update({ where: { id: accountId }, data: { balance: nextBalance } });
  const categoryId = await trouverCategorieAuto(tx, accountId, "CREDIT", opts.note);
  await tx.ledgerEntry.create({
    data: {
      accountId,
      transferId: opts.transferId,
      type: "CREDIT",
      amount,
      balanceAfter: nextBalance,
      note: opts.note,
      categoryId,
    },
  });
}

async function internalTransferTx(tx: Tx, transferId: string) {
  const transfer = await tx.transfer.findUniqueOrThrow({ where: { id: transferId } });
  if (!transfer.fromAccountId || !transfer.toAccountId) {
    throw new Error("Virement interne invalide: compte source/destination manquant");
  }
  // Les deux comptes sont verrouillés AVANT toute lecture de solde, dans un ordre
  // commun à tous les appelants : personne ne peut s'intercaler entre le débit et
  // le crédit, et deux virements croisés ne se bloquent pas mutuellement.
  await lockAccounts(tx, [transfer.fromAccountId, transfer.toAccountId]);

  // Les notes du registre sont lues par le client : on y met le numéro de compte
  // lisible (EK…), jamais l'identifiant technique.
  const [from, to] = await Promise.all([
    tx.account.findUniqueOrThrow({
      where: { id: transfer.fromAccountId },
      select: { accountNumber: true },
    }),
    tx.account.findUniqueOrThrow({
      where: { id: transfer.toAccountId },
      select: { accountNumber: true },
    }),
  ]);
  await debitAccount(tx, transfer.fromAccountId, transfer.amount, {
    transferId,
    note: `Virement interne vers ${to.accountNumber}`,
  });
  await creditAccount(tx, transfer.toAccountId, transfer.amount, {
    transferId,
    note: `Virement interne depuis ${from.accountNumber}`,
  });
}

async function externalTransferTx(tx: Tx, transferId: string) {
  const transfer = await tx.transfer.findUniqueOrThrow({ where: { id: transferId } });
  if (!transfer.fromAccountId) {
    throw new Error("Virement externe invalide: compte source manquant");
  }
  await debitAccount(tx, transfer.fromAccountId, transfer.amount, {
    transferId,
    note: `Virement externe vers ${transfer.beneficiaryName ?? "bénéficiaire externe"}`,
  });
}

/**
 * Exécute un virement interne (compte EKBANKING → compte EKBANKING) de façon atomique.
 *
 * `tx` permet à l'appelant d'inscrire le mouvement dans SA transaction, pour que la
 * transition d'état du virement et le déplacement d'argent réussissent ou échouent
 * ensemble (cf. le palier 100 % de /advance).
 */
export async function executeInternalTransfer(transferId: string, tx?: Tx) {
  if (tx) return internalTransferTx(tx, transferId);
  return prisma.$transaction((t) => internalTransferTx(t, transferId));
}

/** Exécute un virement externe (sortie de fonds vers un bénéficiaire hors EKBANKING). */
export async function executeExternalTransfer(transferId: string, tx?: Tx) {
  if (tx) return externalTransferTx(tx, transferId);
  return prisma.$transaction((t) => externalTransferTx(t, transferId));
}

/**
 * Recalcule TOUTE la chaîne de soldes d'un compte, puis son solde courant.
 *
 * Indispensable après une modification ou une suppression d'écriture par l'admin :
 * chaque LedgerEntry porte le solde après opération, donc toucher une ligne rend
 * fausses toutes les suivantes. On rejoue la chaîne dans l'ordre chronologique.
 *
 * À appeler DANS une transaction (on passe le client transactionnel).
 */
export class NegativeBalanceError extends Error {
  constructor(accountId: string, balance: Prisma.Decimal) {
    super(
      `Cette opération rendrait le solde du compte négatif (${balance.toString()}). ` +
        `Corrigez ou supprimez d'abord les écritures de débit concernées.`
    );
    this.name = "NegativeBalanceError";
    void accountId;
  }
}

/**
 * EXPORTÉE, mais TOUJOURS avec un client transactionnel : c'est l'unique autorité
 * sur la chaîne `balanceAfter` et sur Account.balance. Quiconque supprime ou
 * modifie une écriture DOIT repasser par elle — recopier son arithmétique ailleurs
 * (ou écrire Account.balance à la main) est exactement ce qui produit un relevé
 * dont les opérations ne somment plus au solde affiché.
 * Voir routes/adminTransferDeletion.ts, son seul appelant hors de ce fichier.
 */
export async function recomputeAccountChain(
  tx: Tx,
  accountId: string,
  opts: { allowNegative?: boolean } = {}
) {
  // Le rejeu lit puis réécrit toute la chaîne : il doit exclure tout mouvement
  // concurrent sur ce compte, sans quoi le solde recalculé ignorerait une écriture
  // créée entre-temps.
  await lockAccount(tx, accountId);

  const entries = await tx.ledgerEntry.findMany({
    where: { accountId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, type: true, amount: true, balanceAfter: true },
  });

  let running = new Prisma.Decimal(0);
  for (const entry of entries) {
    running = entry.type === "CREDIT" ? running.plus(entry.amount) : running.minus(entry.amount);
    // N'écrit que si la valeur a réellement changé : évite des écritures inutiles.
    if (!entry.balanceAfter.equals(running)) {
      await tx.ledgerEntry.update({ where: { id: entry.id }, data: { balanceAfter: running } });
    }
  }

  // Une modification ou une suppression d'écriture ne doit pas pouvoir faire passer
  // le compte sous zéro par la porte de service : on lève, la transaction est
  // annulée, et RIEN n'est modifié (ni la chaîne, ni le solde, ni l'écriture visée).
  if (!opts.allowNegative && running.isNegative()) {
    throw new NegativeBalanceError(accountId, running);
  }

  await tx.account.update({ where: { id: accountId }, data: { balance: running } });
  return running;
}

export interface LedgerEntryEdit {
  type?: "DEBIT" | "CREDIT";
  amount?: Prisma.Decimal.Value;
  note?: string | null;
  createdAt?: Date;
}

/**
 * Modifie une écriture puis rejoue la chaîne du compte.
 * Renvoie le nouveau solde du compte.
 */
export async function updateLedgerEntry(entryId: string, edit: LedgerEntryEdit) {
  return prisma.$transaction(async (tx) => {
    const entry = await tx.ledgerEntry.findUniqueOrThrow({ where: { id: entryId } });

    const data: Record<string, unknown> = {};
    if (edit.type !== undefined) data.type = edit.type;
    if (edit.amount !== undefined) {
      const amount = new Prisma.Decimal(edit.amount);
      if (amount.isNegative() || amount.isZero()) {
        throw new Error("Le montant d'une écriture doit être strictement positif.");
      }
      data.amount = amount;
    }
    if (edit.note !== undefined) data.note = edit.note;
    if (edit.createdAt !== undefined) data.createdAt = edit.createdAt;

    await tx.ledgerEntry.update({ where: { id: entryId }, data });
    const balance = await recomputeAccountChain(tx, entry.accountId);
    return { accountId: entry.accountId, balance };
  });
}

/**
 * Supprime une écriture puis rejoue la chaîne du compte.
 * Renvoie le nouveau solde du compte.
 */
export async function deleteLedgerEntry(entryId: string) {
  return prisma.$transaction(async (tx) => {
    const entry = await tx.ledgerEntry.findUniqueOrThrow({ where: { id: entryId } });
    await tx.ledgerEntry.delete({ where: { id: entryId } });
    const balance = await recomputeAccountChain(tx, entry.accountId);
    return { accountId: entry.accountId, balance };
  });
}

/**
 * Rejoue la chaîne d'un compte sans rien modifier (outil de réparation).
 * Il doit pouvoir remettre d'aplomb un compte DÉJÀ négatif : c'est le seul appelant
 * autorisé à écrire un solde négatif, car il ne fait que refléter le registre.
 */
export async function recomputeAccount(accountId: string) {
  return prisma.$transaction(async (tx) =>
    recomputeAccountChain(tx, accountId, { allowNegative: true })
  );
}

/** Ajustement manuel admin (dépôt/retrait direct) — hors virement, avec raison obligatoire. */
export async function applyManualAdjustment(
  accountId: string,
  amount: Prisma.Decimal.Value,
  reason: string
) {
  const isCredit = new Prisma.Decimal(amount).isPositive();
  return prisma.$transaction(async (tx) => {
    if (isCredit) {
      await creditAccount(tx, accountId, amount, { note: `Ajustement manuel: ${reason}` });
    } else {
      await debitAccount(tx, accountId, new Prisma.Decimal(amount).abs(), {
        note: `Ajustement manuel: ${reason}`,
      });
    }
  });
}
