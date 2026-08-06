import "dotenv/config";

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

export const env = {
  port: Number(process.env.PORT ?? 4100),
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProduction,
  /** Racine publique (sans barre finale), ou chaîne vide si non configurée. */
  publicBaseUrl: publicBaseUrl(),
  jwtSecret: required("JWT_SECRET"),
  /// Clé de chiffrement des données de carte (numéro, CVV). Distincte du secret JWT :
  /// une fuite de jeton ne doit pas donner accès aux numéros de carte.
  cardEncryptionKey: required("CARD_ENCRYPTION_KEY"),
  seedAdminEmail: process.env.SEED_ADMIN_EMAIL ?? "admin@ekbanking.dev",
  seedAdminPassword: seedPassword(),
  seedAdminName: process.env.SEED_ADMIN_NAME ?? "Administrateur EKBANKING",
};
