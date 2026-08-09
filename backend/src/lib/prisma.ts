import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

/**
 * COLONNES SECRÈTES DU MODÈLE User — à retirer de TOUTE réponse d'API.
 *
 * À poser en `omit:` partout où une ligne User est renvoyée, y compris en
 * inclusion imbriquée (`include: { user: { omit: SECRETS_CLIENT } }`).
 *
 * Pourquoi une constante partagée plutôt qu'un `omit: { passwordHash: true }`
 * écrit à chaque appel : ce dernier n'omettait QUE le mot de passe, si bien que
 * les colonnes ajoutées ensuite au modèle sortaient telles quelles. Le panneau
 * d'administration recevait ainsi, en clair sur le réseau et dans le cache du
 * navigateur, le secret TOTP chiffré, les empreintes des codes de secours et
 * l'empreinte bcrypt du code PIN — un code à six chiffres, donc 10^6 candidats,
 * qui se casse hors ligne en quelques heures et permet ensuite d'approuver une
 * connexion par QR code au nom du client.
 *
 * ⚠️ TOUTE nouvelle colonne secrète du modèle User doit être ajoutée ICI.
 */
export const SECRETS_CLIENT = {
  passwordHash: true,
  totpSecretEncrypted: true,
  totpBackupCodesHashed: true,
  pinHash: true,
  /**
   * Empreinte bcrypt du code de CONNEXION à six chiffres.
   *
   * Elle manquait à cette liste et sortait donc par tous les `omit:
   * SECRETS_CLIENT` — dont la LISTE de tous les clients du back-office. C'est
   * exactement l'argument développé plus haut pour pinHash (six chiffres, 10^6
   * candidats, cassable hors ligne), en plus grave : pinHash ne fait
   * qu'APPROUVER une session ouverte ailleurs, loginCodeHash en OUVRE une
   * (routes/auth.ts). Aucune route n'en a besoin en VALEUR — celles qui le
   * lisent (adminSecurity.ts, auth.ts) le font par un `select` explicite, que
   * l'omit ne touche pas.
   */
  loginCodeHash: true,
  verificationTokenHash: true,
} as const;
