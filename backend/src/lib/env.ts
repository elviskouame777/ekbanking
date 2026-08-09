import "dotenv/config";
import crypto from "node:crypto";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Variable d'environnement manquante: ${name}`);
  return value;
}

const isProduction = (process.env.NODE_ENV ?? "development") === "production";

/**
 * Mot de passe de l'administrateur initial.
 *
 * En développement, un repli commode évite d'avoir à configurer quoi que ce soit.
 * En PRODUCTION ce repli serait un trou béant : sa valeur est écrite dans le code
 * source, donc publique dès que le dépôt l'est. On préfère refuser de démarrer —
 * une erreur au déploiement se voit tout de suite, un back-office ouvert à qui a
 * lu le dépôt ne se voit jamais.
 */
/// Valeur de confort du développement. Elle est écrite dans ce fichier et dans la
/// documentation : la refuser explicitement en production, sinon un simple
/// copier-coller depuis le guide rouvrirait le trou qu'on vient de fermer.
const MOT_DE_PASSE_DEV = "ChangeMe123!";

function seedPassword(): string {
  const fourni = process.env.SEED_ADMIN_PASSWORD;

  if (isProduction && fourni === MOT_DE_PASSE_DEV) {
    throw new Error(
      "SEED_ADMIN_PASSWORD vaut le mot de passe de développement, qui figure dans le " +
        "code source et dans la documentation publique. Choisissez-en un autre."
    );
  }
  if (fourni && fourni.length >= 10) return fourni;

  if (isProduction) {
    throw new Error(
      "SEED_ADMIN_PASSWORD est absent ou trop court (10 caractères minimum). " +
        "En production, refuser de démarrer vaut mieux que créer un administrateur " +
        "avec un mot de passe écrit dans le code source."
    );
  }
  if (fourni) {
    console.warn("⚠️  SEED_ADMIN_PASSWORD fait moins de 10 caractères — toléré en développement seulement.");
    return fourni;
  }
  return "ChangeMe123!";
}

/**
 * Racine publique du service, telle qu'un navigateur la voit.
 *
 * ⚠️ SÉCURITÉ. Tout ce qui fabrique un lien DESTINÉ À ÊTRE OUVERT AILLEURS (le
 * lien de confirmation d'adresse, l'URL encodée dans un QR code de connexion)
 * doit partir d'ici, et JAMAIS d'un en-tête de la requête : `request.host` et
 * `request.protocol` honorent X-Forwarded-Host / X-Forwarded-Proto, que
 * n'importe quel appelant écrit à sa guise. Une API qui déduirait l'origine de
 * ces en-têtes fabriquerait, à la demande, un QR code envoyant le téléphone
 * d'un client sur le domaine d'un attaquant — avec un identifiant de session
 * réel en paramètre.
 *
 * Vide en développement : les modules concernés retombent alors sur l'en-tête
 * `Host` RÉEL (celui sur lequel le routeur a aiguillé), ce qui suffit sur
 * localhost. En production, render.yaml la fixe.
 */
function publicBaseUrl(): string {
  const brut = (process.env.PUBLIC_BASE_URL ?? "").trim();
  if (!brut) return "";
  return brut.replace(/\/+$/, "");
}

/**
 * Clé de chiffrement des PIÈCES DU DOSSIER CLIENT et des justificatifs de
 * virement (lib/privateFiles.ts).
 *
 * DISTINCTE DE `CARD_ENCRYPTION_KEY`, ET CE N'EST PAS UNE COQUETTERIE : une
 * clé par usage fait que compromettre les numéros de carte n'ouvre pas les
 * cartes d'identité, et réciproquement. Les réunir n'économiserait qu'une
 * ligne de configuration, au prix de la seule chose qui limite la portée d'une
 * fuite.
 *
 * En PRODUCTION, elle est exigée : refuser de démarrer se voit tout de suite,
 * des pièces d'identité écrites avec une clé de repli devinable ne se voient
 * jamais. En développement, un repli DÉRIVÉ (et distinct de la clé de carte)
 * évite d'immobiliser un poste qui n'a pas encore la variable — au prix d'un
 * avertissement à chaque démarrage.
 *
 * ⚠️ NE JAMAIS LA CHANGER SUR UN SERVICE EN SERVICE : les pièces déjà
 * chiffrées deviendraient illisibles (le déchiffrement échoue franchement, il
 * ne rend pas des octets faux).
 */
function documentEncryptionKey(jwtSecret: string): string {
  const fournie = (process.env.DOCUMENT_ENCRYPTION_KEY ?? "").trim();
  if (fournie) return fournie;

  if (isProduction) {
    throw new Error(
      "DOCUMENT_ENCRYPTION_KEY est absente. Elle chiffre les pièces d'identité des clients " +
        "au repos ; sans elle, une sauvegarde de disque les rendrait lisibles telles quelles. " +
        "Générez-la une fois (openssl rand -hex 32) et NE LA CHANGEZ PLUS."
    );
  }
  console.warn(
    "⚠️  DOCUMENT_ENCRYPTION_KEY absente : clé de développement dérivée. Les pièces déposées " +
      "avec cette clé seront illisibles une fois la vraie clé posée. Toléré hors production seulement."
  );
  // Domaine séparé : le résultat ne peut coïncider ni avec le secret JWT ni
  // avec la clé de carte, même si celles-ci se ressemblaient.
  return crypto
    .createHash("sha256")
    .update(`ekbanking:document-encryption:dev:${jwtSecret}`, "utf8")
    .digest("hex");
}

const jwtSecretValue = required("JWT_SECRET");

export const env = {
  port: Number(process.env.PORT ?? 4100),
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProduction,
  /** Racine publique (sans barre finale), ou chaîne vide si non configurée. */
  publicBaseUrl: publicBaseUrl(),
  jwtSecret: jwtSecretValue,
  /// Clé de chiffrement des données de carte (numéro, CVV). Distincte du secret JWT :
  /// une fuite de jeton ne doit pas donner accès aux numéros de carte.
  cardEncryptionKey: required("CARD_ENCRYPTION_KEY"),
  /// Clé de chiffrement des pièces justificatives au repos. Voir ci-dessus.
  documentEncryptionKey: documentEncryptionKey(jwtSecretValue),
  seedAdminEmail: process.env.SEED_ADMIN_EMAIL ?? "admin@ekbanking.dev",
  seedAdminPassword: seedPassword(),
  /**
   * Nom d'affichage de l'administrateur initial — CHAÎNE VIDE PAR DÉFAUT, et
   * c'est volontaire.
   *
   * Ce nom n'est pas décoratif : c'est lui que le titulaire lit au-dessus de
   * chaque réponse dans sa messagerie (Message.senderName, figé à l'envoi) et
   * dans l'e-mail qui l'en avertit. Y écrire « Administrateur EKBANKING »
   * faisait deux dégâts : le client se voyait répondre par un « administrateur »
   * (le vocabulaire interne de la banque, pas le sien), et surtout le nom de la
   * marque était FIGÉ ICI — une banque installée sous un autre nom continuait
   * d'écrire « EKBANKING » à ses clients.
   *
   * Vide ⇒ seed.ts compose « Conseiller <marque> » à partir de SiteSetting, la
   * seule source de vérité de la marque. Renseignée, la variable gagne : un
   * exploitant qui veut un autre libellé n'a rien à contourner.
   */
  seedAdminName: (process.env.SEED_ADMIN_NAME ?? "").trim(),
};
