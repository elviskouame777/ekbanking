import { prisma } from "./prisma.js";

/**
 * Messages de la banque au client, consultables dans son espace.
 *
 * Règle : une notification ne doit JAMAIS faire échouer l'action qu'elle accompagne.
 * Si l'écriture échoue, on l'avale — un client ne doit pas perdre son virement parce
 * que la banque n'a pas réussi à lui écrire.
 */

export type NotificationType =
  | "ACCOUNT_CREATED"
  | "DOCUMENT_DOWNLOADED"
  | "TRANSFER_STATUS"
  | "CARD_STATUS"
  | "BENEFICIARY_STATUS"
  | "PROFILE_UPDATED"
  | "SECURITY"
  /**
   * Réponse du conseiller dans la messagerie sécurisée.
   *
   * Le CORPS DU MESSAGE N'EST JAMAIS RECOPIÉ dans la notification : celle-ci dit
   * qu'une réponse est arrivée et renvoie vers le fil, rien de plus. Une
   * notification s'affiche dans une liste, dans une pastille, potentiellement
   * sur un écran verrouillé — la correspondance, elle, ne se lit que dans la
   * messagerie, après authentification.
   */
  | "MESSAGE"
  /**
   * Annonce NOMINATIVE de la banque (voir routes/alerts.ts).
   *
   * Déposée pour un destinataire unique seulement. Une diffusion à TOUS n'en
   * dépose aucune : ce serait une ligne par client et par annonce, exactement
   * la facture que le modèle ClientAlert existe pour éviter. La trace des
   * diffusions est rendue par GET /api/client/alerts?inclureFermees=1, que la
   * page des notifications relit sans écrire.
   */
  | "BANK_ALERT";

export async function notify(
  userId: string,
  type: NotificationType,
  title: string,
  body: string,
  href?: string
) {
  try {
    await prisma.notification.create({ data: { userId, type, title, body, href } });
  } catch {
    /* Voir l'en-tête : une notification perdue ne casse jamais l'opération métier. */
  }
}

/** Notifie le titulaire d'un compte à partir de l'identifiant du compte. */
export async function notifyAccountOwner(
  accountId: string,
  type: NotificationType,
  title: string,
  body: string,
  href?: string
) {
  try {
    const account = await prisma.account.findUnique({
      where: { id: accountId },
      select: { userId: true },
    });
    if (account) await notify(account.userId, type, title, body, href);
  } catch {
    /* idem */
  }
}
