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
  verificationTokenHash: true,
} as const;
