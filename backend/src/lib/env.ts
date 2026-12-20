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
    console.warn(
      "⚠️  SEED_ADMIN_PASSWORD fait moins de 10 caractères — toléré en développement seulement."
    );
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

/* ─── Rotation du secret JWT ──────────────────────────────────────────
   Deux secrets coexistent pendant une fenêtre de rotation :

     JWT_SECRET_CURRENT  → celui qui SIGNE les nouveaux jetons
     JWT_SECRET_PREVIOUS → encore ACCEPTÉ à la vérification, le temps
                           que les sessions signées avant la rotation
                           arrivent à expiration (12 h par défaut)

   Compat historique : si seul JWT_SECRET est posé, il vaut CURRENT et
   PREVIOUS est vide. Aucun déploiement n'est cassé par cette PR.

   Marche à suivre pour une rotation en production (voir README) :
     1. openssl rand -hex 32              → nouveau_secret
     2. Dans le .env de prod :
          JWT_SECRET_CURRENT=nouveau_secret
          JWT_SECRET_PREVIOUS=<ancienne valeur de JWT_SECRET>
     3. Redémarrer le serveur.
     4. Dans le back-office → Sécurité → « Démarrer la rotation » : pose
        TokenSetting.previousSecretAcceptedUntil = now + 12 h.
     5. 12 h plus tard, retirer JWT_SECRET_PREVIOUS du .env + redémarrer.
     6. Dans un cycle suivant, la variable JWT_SECRET héritée peut être
        supprimée (JWT_SECRET_CURRENT la remplace pour de bon).

   Le serveur ne lit JAMAIS les secrets depuis la DB — leur source est
   et reste le .env. La DB ne stocke que la FENÊTRE d'acceptation. */
const jwtSecretCurrent =
  process.env.JWT_SECRET_CURRENT?.trim() || process.env.JWT_SECRET?.trim() || "";
if (!jwtSecretCurrent) {
  throw new Error(
    "Secret JWT absent : posez JWT_SECRET_CURRENT (ou JWT_SECRET en mode compat). " +
      "openssl rand -hex 32 en pose un robuste."
  );
}
const jwtSecretPrevious = process.env.JWT_SECRET_PREVIOUS?.trim() || null;

/* Clé pour dériver les clés documents en dev. On garde la MÊME valeur
   entre deux rotations : ce qui a été chiffré avec l'ancien CURRENT doit
   rester lisible. On prend donc PREVIOUS en priorité s'il existe (c'est
   l'ancien CURRENT), sinon CURRENT. En prod DOCUMENT_ENCRYPTION_KEY est
   obligatoire (voir plus bas), donc ce choix n'affecte que le dev. */
const jwtSecretValue = jwtSecretPrevious || jwtSecretCurrent;

export const env = {
  port: Number(process.env.PORT ?? 4100),
  nodeEnv: process.env.NODE_ENV ?? "development",
  isProduction,
  /** Racine publique (sans barre finale), ou chaîne vide si non configurée. */
  publicBaseUrl: publicBaseUrl(),
  /**
   * @deprecated Utiliser jwtSecretCurrent / jwtSecretPrevious pour
   * signer et vérifier. Cette alias reste pour compat du code hors
   * auth.ts qui dérivait encore des choses du secret (dev only).
   */
  jwtSecret: jwtSecretCurrent,
  /** Secret qui signe les NOUVEAUX jetons. */
  jwtSecretCurrent,
  /** Secret ENCORE accepté à la vérification pendant la rotation (ou null). */
  jwtSecretPrevious,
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
   * dans l'e-mail qui l'en avertit. Y écrire « Administrateur OpenBanking »
   * faisait deux dégâts : le client se voyait répondre par un « administrateur »
   * (le vocabulaire interne de la banque, pas le sien), et surtout le nom de la
   * marque était FIGÉ ICI — une banque installée sous un autre nom continuait
   * d'écrire « OpenBanking » à ses clients.
   *
   * Vide ⇒ seed.ts compose « Conseiller <marque> » à partir de SiteSetting, la
   * seule source de vérité de la marque. Renseignée, la variable gagne : un
   * exploitant qui veut un autre libellé n'a rien à contourner.
   */
  seedAdminName: (process.env.SEED_ADMIN_NAME ?? "").trim(),

  /**
   * SEED D'INSTALLATION « 1-CLIC » (vient d'EKPanel / docker-compose)
   *
   * Ces variables permettent à un orchestrateur (EKPanel, Ansible, Terraform)
   * de poser la **banque initiale** + son **thème** au tout premier boot,
   * sans que le SUPERADMIN ait à ouvrir le back-office. Toutes OPTIONNELLES
   * et traitées par seed.ts, strictement :
   *   · ne touchent RIEN en base déjà peuplée (seed idempotent)
   *   · ne verrouillent rien pour la suite : le SUPERADMIN garde la main
   *
   * SEED_BANK_SLUG      Identifiant technique (ex: « saham »). Vide ⇒ aucune
   *                     banque n'est créée (installation mono-banque classique).
   * SEED_BANK_NAME      Nom lisible (« Banque Saham »). Requis si SLUG donné.
   * SEED_BANK_PRIMARY_COLOR, SEED_BANK_SECONDARY_COLOR : couleurs #RRGGBB,
   *                     défauts posés par Prisma si vides.
   *
   * Quand SEED_BANK_SLUG est posé ET que le seed crée l'admin initial, l'admin
   * est AFFILIÉ à cette banque. Sur une base déjà peuplée, le seed ne retouche
   * jamais l'affiliation (voir seed.ts).
   */
  seedBankSlug: (process.env.SEED_BANK_SLUG ?? "").trim().toLowerCase(),
  seedBankName: (process.env.SEED_BANK_NAME ?? "").trim(),
  seedBankPrimaryColor: (process.env.SEED_BANK_PRIMARY_COLOR ?? "").trim(),
  seedBankSecondaryColor: (process.env.SEED_BANK_SECONDARY_COLOR ?? "").trim(),

  /**
   * SEED_SITE_THEME_PRESET : preset de thème (voir THEME_PRESETS_AUTORISES
   * dans lib/siteConfig.ts) posé dans SiteSetting au premier boot si la ligne
   * n'existe pas encore. Valeur inconnue ⇒ ignorée silencieusement (fallback
   * sur 'defaut' côté siteConfig). Ne réécrit jamais un thème déjà choisi.
   */
  seedSiteThemePreset: (process.env.SEED_SITE_THEME_PRESET ?? "").trim(),
};
