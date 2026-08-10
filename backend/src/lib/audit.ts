import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

/**
 * Écrit une ligne au journal d'audit.
 *
 * `tx` — CLIENT TRANSACTIONNEL OPTIONNEL, sur le même patron que
 * lib/ledger.ts (executeInternalTransfer, executeExternalTransfer).
 *
 * ⚠️ QUAND FAUT-IL LE PASSER. Par défaut, la trace est une écriture SÉPARÉE :
 * elle survit à l'échec de l'action journalisée, et c'est ce qu'on veut quand
 * l'acte reste rattrapable (« une trace sans effet » est un bruit lisible).
 * Mais lorsque la trace est la SEULE mémoire d'un acte IRRÉVERSIBLE — la
 * suppression d'un virement exécuté et de ses écritures comptables
 * (routes/adminTransferDeletion.ts) —, une écriture séparée peut échouer APRÈS
 * le commit destructeur : de l'argent aurait bougé sur deux comptes sans qu'une
 * ligne dise pourquoi, par qui, ni quoi. Mesuré sur ce serveur. En passant `tx`,
 * la trace et l'effacement commitent ENSEMBLE : le pire cas redevient « une
 * suppression annulée », jamais « un effacement muet ».
 */
export async function logAdminAction(
  adminId: string,
  action: string,
  entityType: string,
  entityId: string,
  meta?: Record<string, unknown>,
  tx?: Prisma.TransactionClient
) {
  await (tx ?? prisma).auditLog.create({
    data: {
      actorType: "ADMIN",
      actorId: adminId,
      action,
      entityType,
      entityId,
      meta: meta as Prisma.InputJsonValue | undefined,
    },
  });
}
