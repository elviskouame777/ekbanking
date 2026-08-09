import path from "node:path";
import fs from "node:fs/promises";
import nodemailer, { type Transporter } from "nodemailer";
import { env } from "./env.js";
import { prisma } from "./prisma.js";
import { decryptSecret } from "./crypto.js";
import { SINGLETON_ID } from "./siteConfig.js";
import { UPLOADS_DIR, SHARED_DIR } from "./storage.js";

/**
 * ENVOI D'E-MAILS — best effort, jamais bloquant.
 * ─────────────────────────────────────────────────────────────────────────────
 * La configuration d'envoi se règle désormais DEPUIS L'ADMINISTRATION
 * (« Configuration » → « Envoi d'e-mails »), et non plus seulement par variables
 * d'environnement. L'ordre de résolution est :
 *
 *   1. la ligne SiteSetting, si smtpEnabled est vrai et qu'un hôte y figure ;
 *   2. à défaut, les variables SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER /
 *      SMTP_PASS / SMTP_FROM — les réglages Render existants continuent donc de
 *      fonctionner tant que rien n'est saisi dans l'admin ;
 *   3. si rien nulle part, l'envoi est simplement IGNORÉ. C'est un cas NORMAL,
 *      pas une panne : la banque a tourné des mois sans SMTP.
 *
 * ⚠️ RÈGLES CARDINALES, les mêmes que lib/telegram.ts :
 *
 *   • envoyerEmail() ne lève JAMAIS. Tout échec (configuration absente, serveur
 *     injoignable, adresse refusée) ressort par { envoye: false, raison }.
 *     Aucune opération bancaire ne peut être annulée par un courrier perdu.
 *   • une panne SMTP ne doit pas non plus RALENTIR l'opération : un serveur qui
 *     ne répond pas pendrait jusqu'à expiration du socket. Les trois délais de
 *     nodemailer sont donc plafonnés à 7 secondes (TIMEOUT_MS).
 *   • le mot de passe SMTP est stocké CHIFFRÉ, n'est jamais renvoyé par l'API et
 *     n'apparaît dans AUCUN journal : nodemailer peut le recracher dans ses
 *     messages d'erreur, tout texte journalisé passe donc par masquerMotDePasse().
 */

export interface ResultatEnvoi {
  envoye: boolean;
  /** Motif lisible de l'échec. Destiné aux logs et à l'admin, jamais au visiteur. */
  raison?: string;
  /**
   * Code technique de l'échec (« EAUTH », « ECONNREFUSED », « ETIMEDOUT »…).
   * C'est la SEULE partie de l'échec qui ait sa place dans une table permanente :
   * elle ne peut porter aucun fragment de la réponse du serveur distant, donc
   * aucun fragment du mot de passe. Voir routes/adminConfig.ts (meta d'audit).
   */
  code?: string;
}

export interface MessageEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** Vert de la charte EKBANKING. Les e-mails ne peuvent pas lire theme.css : la
 *  couleur est donc écrite ici, en un seul endroit, et nulle part ailleurs. */
const VERT_BANQUE = "#213A38";
const VERT_CLAIR = "#3F7A6E";
const ENCRE = "#1B2422";
const ENCRE_DOUCE = "#5A6663";
const FOND = "#F4F6F5";

/** Plafond des trois délais nodemailer. Voir l'en-tête : un SMTP muet ne doit pas
 *  retenir une requête bancaire. 7 s laissent le temps d'un vrai serveur lent. */
const TIMEOUT_MS = 7_000;

/** Durée de vie du cache de configuration. Un enregistrement depuis l'admin
 *  invalide le cache immédiatement (invaliderCacheSmtp) ; ce délai ne sert qu'à
 *  rattraper une modification faite par une AUTRE instance du serveur. */
const TTL_CONFIG_MS = 30_000;

// ─────────────────────────────────────────────────────────────
// Résolution de la configuration
// ─────────────────────────────────────────────────────────────

export type SourceSmtp = "base" | "environnement";

interface ConfigSmtp {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  /** En-tête From complet, nom d'affichage compris. */
  from: string;
  /** Adresse seule, pour l'affichage dans l'administration. */
  fromEmail: string;
  fromName?: string;
  source: SourceSmtp;
}

type ResolutionSmtp = { config: ConfigSmtp } | { manque: string };

function lireVariable(nom: string): string | undefined {
  const brut = process.env[nom];
  if (typeof brut !== "string") return undefined;
  const valeur = brut.trim();
  return valeur.length > 0 ? valeur : undefined;
}

/** Assemble l'en-tête From : « "EKBANKING" <banque@exemple.fr> ». */
function composerFrom(email: string, nom?: string | null): string {
  const propre = (nom ?? "").replace(/["\\\r\n]/g, "").trim();
  return propre ? `"${propre}" <${email}>` : email;
}

/**
 * Configuration issue des VARIABLES D'ENVIRONNEMENT (le repli historique).
 * Le port par défaut suit SMTP_SECURE (465 en TLS implicite, 587 en STARTTLS).
 */
function chargerConfigEnv(): ResolutionSmtp {
  const host = lireVariable("SMTP_HOST");
  const from = lireVariable("SMTP_FROM");

  const absents: string[] = [];
  if (!host) absents.push("SMTP_HOST");
  if (!from) absents.push("SMTP_FROM");
  if (!host || !from) {
    return {
      manque:
        `aucun serveur d'envoi configuré — ni dans l'administration, ni dans l'environnement ` +
        `(${absents.join(", ")} manquant·e·s)`,
    };
  }

  const secure = (lireVariable("SMTP_SECURE") ?? "false").toLowerCase() === "true";

  const portBrut = lireVariable("SMTP_PORT");
  let port = secure ? 465 : 587;
  if (portBrut !== undefined) {
    const n = Number(portBrut);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) {
      return { manque: `SMTP_PORT invalide (« ${portBrut} »)` };
    }
    port = n;
  }

  const user = lireVariable("SMTP_USER");
  const pass = lireVariable("SMTP_PASS");
  // Un identifiant sans mot de passe (ou l'inverse) est une configuration à
  // moitié saisie : elle échouerait à l'authentification. On le dit tout de suite.
  if ((user && !pass) || (!user && pass)) {
    return { manque: "SMTP_USER et SMTP_PASS doivent être fournis ensemble" };
  }

  return {
    config: { host, port, secure, user, pass, from, fromEmail: from, source: "environnement" },
  };
}

/**
 * Configuration issue de la BASE (écran d'administration).
 * Ne crée JAMAIS la ligne singleton (contrairement à getSiteSetting) : envoyer un
 * courrier ne doit pas écrire en base. Renvoie null si la configuration en base
 * n'est pas exploitable — l'appelant retombe alors sur l'environnement.
 */
async function chargerConfigBase(): Promise<ConfigSmtp | null> {
  try {
    const setting = await prisma.siteSetting.findUnique({
      where: { id: SINGLETON_ID },
      select: {
        smtpEnabled: true,
        smtpHost: true,
        smtpPort: true,
        smtpSecure: true,
        smtpUser: true,
        smtpPasswordEncrypted: true,
        smtpFromEmail: true,
        smtpFromName: true,
      },
    });
    if (!setting) return null;
    if (!setting.smtpEnabled) return null;

    const host = setting.smtpHost?.trim();
    const fromEmail = setting.smtpFromEmail?.trim();
    if (!host || !fromEmail) return null;

    const secure = setting.smtpSecure;
    const port = setting.smtpPort ?? (secure ? 465 : 587);
    const user = setting.smtpUser?.trim() || undefined;
    const pass = decryptSecret(setting.smtpPasswordEncrypted) ?? undefined;

    return {
      host,
      port,
      secure,
      user,
      // Un identifiant sans mot de passe déchiffrable (clé de chiffrement changée)
      // partirait en authentification vouée à l'échec : on n'authentifie pas.
      pass: user && pass ? pass : undefined,
      from: composerFrom(fromEmail, setting.smtpFromName),
      fromEmail,
      fromName: setting.smtpFromName?.trim() || undefined,
      source: "base",
    };
  } catch {
    // Base injoignable : on laisse le repli environnement décider.
    return null;
  }
}

let cacheResolution: { valeur: ResolutionSmtp; expire: number } | null = null;
let transporteur: { cle: string; instance: Transporter } | null = null;

/**
 * Vue SYNCHRONE du dernier état connu, pour smtpEstConfigure() — que routes/verify.ts
 * appelle sans pouvoir attendre. `null` = jamais résolu depuis le démarrage.
 */
let snapshotConfigure: boolean | null = null;

/**
 * À appeler après toute modification de la configuration depuis l'administration.
 * Sans cela, l'admin change ses réglages et le serveur continuerait d'utiliser
 * l'ancien transporteur jusqu'au prochain redémarrage.
 */
export function invaliderCacheSmtp(): void {
  cacheResolution = null;
  snapshotConfigure = null;
  if (transporteur) {
    try {
      transporteur.instance.close();
    } catch {
      /* fermer un transporteur déjà mort n'a aucune conséquence */
    }
    transporteur = null;
  }
}

/** Base d'abord, environnement en repli. Résultat mémorisé (voir TTL_CONFIG_MS). */
async function resoudreConfig(): Promise<ResolutionSmtp> {
  const maintenant = Date.now();
  if (cacheResolution && cacheResolution.expire > maintenant) return cacheResolution.valeur;

  const base = await chargerConfigBase();
  const valeur: ResolutionSmtp = base ? { config: base } : chargerConfigEnv();

  cacheResolution = { valeur, expire: maintenant + TTL_CONFIG_MS };
  snapshotConfigure = "config" in valeur;
  return valeur;
}

/**
 * Vrai si un envoi est possible en l'état.
 *
 * SYNCHRONE, parce que routes/verify.ts s'en sert au milieu d'une réponse HTTP.
 * Tant que la configuration n'a jamais été résolue, on répond d'après le seul
 * élément lisible sans base — l'environnement — et on amorce la résolution pour
 * les appels suivants. En pratique le premier envoi (ou la première ouverture de
 * l'écran de configuration) suffit à renseigner le cache.
 */
export function smtpEstConfigure(): boolean {
  if (snapshotConfigure === null) {
    void resoudreConfig().catch(() => {
      /* ne jamais laisser une lecture de configuration casser l'appelant */
    });
    return "config" in chargerConfigEnv();
  }
  return snapshotConfigure;
}

/** Version exacte de smtpEstConfigure(), pour les appelants qui peuvent attendre. */
export async function smtpEstConfigureAsync(): Promise<boolean> {
  return "config" in (await resoudreConfig());
}

/**
 * État de la configuration effective, pour l'écran d'administration.
 * NE CONTIENT JAMAIS LE MOT DE PASSE — seulement le fait qu'il y en ait un.
 */
export async function decrireConfigSmtp(): Promise<{
  configure: boolean;
  source: SourceSmtp | null;
  host: string | null;
  port: number | null;
  secure: boolean | null;
  user: string | null;
  from: string | null;
  authentifie: boolean;
  manque: string | null;
}> {
  const resolution = await resoudreConfig();
  if ("manque" in resolution) {
    return {
      configure: false,
      source: null,
      host: null,
      port: null,
      secure: null,
      user: null,
      from: null,
      authentifie: false,
      manque: resolution.manque,
    };
  }
  const c = resolution.config;
  return {
    configure: true,
    source: c.source,
    host: c.host,
    port: c.port,
    secure: c.secure,
    user: c.user ?? null,
    from: c.from,
    authentifie: Boolean(c.user && c.pass),
    manque: null,
  };
}

// ─────────────────────────────────────────────────────────────
// Envoi
// ─────────────────────────────────────────────────────────────

function obtenirTransporteur(config: ConfigSmtp): Transporter {
  const cle = JSON.stringify(config);
  if (transporteur && transporteur.cle === cle) return transporteur.instance;
  if (transporteur) {
    try {
      transporteur.instance.close();
    } catch {
      /* rien à faire */
    }
  }
  const instance = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user && config.pass ? { user: config.user, pass: config.pass } : undefined,
    // Un SMTP injoignable ne doit retenir NI une requête HTTP, NI une opération
    // bancaire. Les trois délais sont plafonnés : connexion, bannière, socket.
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
    // Aucun journal interne de nodemailer : c'est là que le mot de passe et le
    // dialogue AUTH complet finiraient dans la sortie standard du serveur.
    logger: false,
    debug: false,
  });
  transporteur = { cle, instance };
  return instance;
}

/**
 * Retire le mot de passe de tout texte destiné à un journal ou à l'administration.
 *
 * ⚠️ Le mot de passe ne circule pas qu'en clair. Beaucoup de serveurs SMTP
 * renvoient, dans leur diagnostic d'échec, la commande fautive TELLE QUELLE :
 * « offending command: AUTH PLAIN AGNvbXB0ZQBtb3REZVBhc3Nl » — et cette charge
 * base64 EST le couple identifiant / mot de passe. Trois filets, dans cet ordre :
 *
 *   1. la charge d'une commande AUTH, masquée SANS connaître la valeur (c'est ce
 *      filet-là qui protège même quand le mot de passe n'est pas à portée) ;
 *   2. les formes « pass= » / « password= » / « pwd= » ;
 *   3. toutes les représentations connues de la valeur elle-même : clair,
 *      base64, base64 sans remplissage, jeton SASL PLAIN complet, URL-encodé.
 */
export function masquerMotDePasse(
  texte: string,
  motDePasse?: string | null,
  identifiant?: string | null
): string {
  // (1) Filet AVEUGLE, posé en premier : il neutralise à lui seul la fuite du
  //     jeton SASL, y compris pour un mot de passe qu'on n'aurait pas sous la main.
  let sortie = texte.replace(
    /\b(AUTH\s+(?:PLAIN|LOGIN|XOAUTH2|CRAM-MD5|DIGEST-MD5))\s+\S+/gi,
    "$1 «masqué»"
  );

  // (2) La forme « pass=… », avant le filtre littéral : sinon les deux se
  //     chevauchent et produisent un message illisible.
  sortie = sortie.replace(/((?:pass|password|pwd)\s*[:=]\s*)(\S+)/gi, "$1«masqué»");

  // (3) La valeur, sous toutes ses formes connues.
  if (motDePasse && motDePasse.length >= 3) {
    const b64 = (valeur: string) => Buffer.from(valeur, "utf8").toString("base64");
    const sasl = b64(`\0${identifiant ?? ""}\0${motDePasse}`);
    const seul = b64(motDePasse);
    const formes = [
      motDePasse,
      seul,
      // Le remplissage « = » est parfois tronqué par le serveur qui recopie.
      seul.replace(/=+$/, ""),
      sasl,
      sasl.replace(/=+$/, ""),
      encodeURIComponent(motDePasse),
    ]
      // Du plus long au plus court : remplacer d'abord la forme complète évite
      // qu'un préfixe (le base64 sans remplissage) ne la coupe en deux.
      .sort((a, b) => b.length - a.length);

    for (const forme of formes) {
      if (forme.length >= 3) sortie = sortie.split(forme).join("«mot de passe masqué»");
    }
  }

  return sortie;
}

/**
 * Traductions FIXES des codes d'échec de nodemailer.
 *
 * ⚠️ C'est la pièce maîtresse : quand le code est connu, on n'utilise PAS le
 * message de l'exception, qui recopie la réponse brute du serveur distant (et
 * avec elle, le cas échéant, la commande AUTH et sa charge). On écrit à la place
 * une phrase de notre cru, qui dit à l'administrateur ce qu'il doit corriger.
 */
const PHRASES_ERREUR: Record<string, string> = {
  EAUTH: "le serveur d'envoi a refusé l'authentification (identifiant ou mot de passe incorrect)",
  ECONNREFUSED: "le serveur d'envoi a refusé la connexion (hôte ou port erroné)",
  ECONNECTION: "connexion au serveur d'envoi impossible",
  ETIMEDOUT: `le serveur d'envoi n'a pas répondu en ${TIMEOUT_MS / 1000} secondes`,
  ESOCKET: "la connexion au serveur d'envoi a échoué (TLS ou port incompatible)",
  ENOTFOUND: "le nom du serveur d'envoi est introuvable (vérifiez l'orthographe de l'hôte)",
  EDNS: "le nom du serveur d'envoi est introuvable (vérifiez l'orthographe de l'hôte)",
  EAI_AGAIN: "le nom du serveur d'envoi n'a pas pu être résolu (panne DNS temporaire)",
  EENVELOPE: "le serveur d'envoi a refusé l'adresse d'expédition ou de destination",
  EMESSAGE: "le serveur d'envoi a refusé le contenu du message",
  ESTREAM: "l'envoi du message a été interrompu",
};

/** Code technique d'une erreur nodemailer, s'il y en a un. */
function codeDeLErreur(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  // Une liste blanche de caractères : le code sert de clé d'audit, il ne doit
  // pas pouvoir transporter un fragment de réponse serveur.
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : undefined;
}

/**
 * Message d'échec lisible, débarrassé du mot de passe.
 *
 * Ordre de préférence : phrase FIXE si le code est connu (rien de la réponse
 * distante n'est alors recopié), sinon le message de l'exception — masqué.
 */
function raisonDeLErreur(err: unknown, motDePasse?: string, identifiant?: string): string {
  const brut = err instanceof Error ? err.message : String(err);
  const code = codeDeLErreur(err);
  const reponse = typeof (err as { response?: unknown } | null)?.response === "string"
    ? ((err as { response: string }).response)
    : undefined;

  const phrase =
    (code ? PHRASES_ERREUR[code] : undefined) ??
    (/timeout/i.test(brut) ? PHRASES_ERREUR.ETIMEDOUT : undefined);

  let texte = phrase ?? brut;

  // Le code SMTP à trois chiffres est la seule portion de la réponse distante
  // qui soit sûre par construction : trois chiffres ne contiennent aucun secret.
  const codeSmtp = /(?:^|\s)(\d{3})(?:[\s-]|$)/.exec(reponse ?? brut)?.[1];
  if (codeSmtp) texte = `${texte} — réponse ${codeSmtp} du serveur`;
  if (code && !texte.includes(code)) texte = `${texte} [${code}]`;

  // Dernier filet, y compris sur nos propres phrases : elles ne contiennent
  // rien de sensible, mais le repli `brut`, lui, peut tout contenir.
  return masquerMotDePasse(texte, motDePasse, identifiant).slice(0, 600);
}

/**
 * Envoie un e-mail. NE LÈVE JAMAIS : tout échec (configuration absente, SMTP
 * injoignable, adresse refusée) ressort par { envoye: false, raison }.
 */
export async function envoyerEmail(message: MessageEmail): Promise<ResultatEnvoi> {
  let resolution: ResolutionSmtp;
  try {
    resolution = await resoudreConfig();
  } catch (err) {
    // Même la lecture de la configuration ne doit pas pouvoir lever ici.
    return { envoye: false, raison: err instanceof Error ? err.message : String(err) };
  }

  if ("manque" in resolution) {
    // Journal EN CLAIR : c'est le seul endroit où l'exploitant apprend qu'un
    // courrier n'est pas parti, tant qu'aucun SMTP n'est branché.
    console.warn(
      `[mailer] E-mail NON envoyé à ${message.to} (« ${message.subject} ») — ${resolution.manque}. ` +
        `L'application reste utilisable : l'administrateur peut transmettre le lien depuis le back-office.`
    );
    return { envoye: false, raison: resolution.manque };
  }

  const config = resolution.config;
  try {
    await obtenirTransporteur(config).sendMail({
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
    return { envoye: true };
  } catch (err) {
    // L'identifiant est passé AVEC le mot de passe : le jeton SASL PLAIN est le
    // base64 de « \0user\0pass », il ne se reconnaît qu'en connaissant les deux.
    const raison = raisonDeLErreur(err, config.pass, config.user);
    console.warn(
      `[mailer] Échec d'envoi à ${message.to} (« ${message.subject} ») — ${raison}. ` +
        `L'opération métier n'est PAS annulée pour autant.`
    );
    return { envoye: false, raison, code: codeDeLErreur(err) };
  }
}

/**
 * Déclenche un envoi SANS l'attendre — l'équivalent de notifierTelegram().
 * À utiliser depuis une route bancaire : la réponse HTTP part immédiatement, et
 * rien de ce qui se passe ici ne peut la faire échouer.
 *
 * `destinataire` et `variables` acceptent une fonction : les lectures en base
 * nécessaires au message (adresse du titulaire, nom du bénéficiaire…) se font
 * alors elles aussi HORS du chemin critique, exactement comme notifierTelegram().
 */
export function notifierParEmail(
  cle: string,
  destinataire: string | (() => Promise<string | null | undefined>),
  variables:
    | Record<string, unknown>
    | (() => Promise<Record<string, unknown>> | Record<string, unknown>) = {}
): void {
  void (async () => {
    try {
      const to = typeof destinataire === "function" ? await destinataire() : destinataire;
      // Pas d'adresse (client supprimé, compte sans titulaire) : on se tait.
      if (!to) return;
      const valeurs = typeof variables === "function" ? await variables() : variables;
      await envoyerModele(cle, to, valeurs);
    } catch {
      /* Voir l'en-tête : un courrier perdu ne casse jamais l'opération métier. */
    }
  })();
}

/**
 * Alerte de sécurité au titulaire, SANS attente.
 *
 * Regroupée ici pour que tous les points d'appel (changement de mot de passe,
 * activation ou ré-enrôlement du second facteur) passent exactement les clés
 * déclarées par le catalogue : une clé qui ne correspondrait pas serait
 * remplacée par du VIDE dans le message reçu par le client.
 */
export function alerterSecuriteParEmail(
  destinataire: string,
  prenom: string,
  evenement: string,
  contexte: { appareil?: string | null; adresseIp?: string | null } = {}
): void {
  notifierParEmail("securite_alerte", destinataire, {
    prenom,
    evenement,
    // Un user-agent complet est illisible dans un e-mail : on le borne.
    appareil: (contexte.appareil ?? "").trim().slice(0, 160) || "appareil inconnu",
    adresseIp: contexte.adresseIp ?? "inconnue",
    lienEspace: `${baseUrlPublique()}/app/login.html`,
  });
}

/**
 * Envoi du courrier de vérification d'adresse, SANS attente.
 *
 * ⚠️ C'est la forme à utiliser depuis une route. Attendre l'envoi mettait la
 * requête HTTP à la merci du serveur d'envoi : une simple faute de frappe dans
 * l'hôte faisait passer une inscription de 0,6 s à 8 s, et faisait de la route
 * de renvoi un oracle (réponse instantanée pour une adresse inconnue, plusieurs
 * secondes pour un client de la banque — de quoi énumérer la clientèle).
 * Seuls les boutons d'ESSAI de l'administration attendent encore le résultat.
 */
export function notifierVerificationParEmail(
  destinataire: string,
  prenom: string,
  token: string
): void {
  void envoyerEmailVerification(destinataire, prenom, token).catch(() => {
    /* envoyerEmailVerification ne lève déjà pas ; ce filet couvre l'imprévu. */
  });
}

/**
 * Racine publique utilisée pour fabriquer les liens cliquables.
 * En développement, un repli sur localhost évite d'avoir à configurer quoi que
 * ce soit ; en production, PUBLIC_BASE_URL doit pointer sur le domaine réel,
 * sinon les liens envoyés aux clients ramènent sur la machine du serveur.
 */
export function baseUrlPublique(): string {
  const fournie = lireVariable("PUBLIC_BASE_URL");
  if (fournie) return fournie.replace(/\/+$/, "");
  if (env.isProduction) {
    console.warn(
      "[mailer] PUBLIC_BASE_URL n'est pas défini en production : les liens envoyés " +
        "aux clients pointeront vers localhost et seront inutilisables."
    );
  }
  return `http://localhost:${env.port}`;
}

/** Lien d'atterrissage de la vérification d'adresse. */
export function lienVerification(token: string): string {
  return `${baseUrlPublique()}/app/verify.html?token=${encodeURIComponent(token)}`;
}

function echapper(valeur: string): string {
  return valeur.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string
  );
}

// ─────────────────────────────────────────────────────────────
// Logo du bandeau
// ─────────────────────────────────────────────────────────────

/**
 * LE LOGO DANS UN E-MAIL N'EST JAMAIS ACQUIS.
 * ─────────────────────────────────────────────────────────────────────────────
 * Gmail, Outlook et la plupart des messageries BLOQUENT les images distantes
 * tant que le destinataire ne les autorise pas, et un courrier de banque dont le
 * bandeau serait vide chez la moitié des lecteurs serait un recul, pas une
 * amélioration. D'où les quatre règles suivies ici, dans cet ordre :
 *
 *   1. le NOM de la banque reste écrit EN TEXTE dans le bandeau, image ou pas.
 *      Le logo s'ajoute à côté du nom, il ne le remplace jamais — c'est pourquoi
 *      le réglage « logo_seul » (logoDisplayMode), qui vaut pour les pages web et
 *      les PDF, n'est délibérément PAS repris ici : sur une page, une image
 *      manquante est un accident ; dans une boîte de réception, c'est le cas
 *      NORMAL. Voir bandeauMarque().
 *   2. l'adresse de l'image est ABSOLUE et en https, fabriquée depuis
 *      PUBLIC_BASE_URL (baseUrlPublique) et JAMAIS depuis un en-tête de requête —
 *      un en-tête Host est falsifiable par l'appelant, et « /uploads/logo.png »
 *      ne veut rien dire dans une boîte de réception. Sans racine publique
 *      utilisable (développement, PUBLIC_BASE_URL absent → localhost), on
 *      n'écrit AUCUNE balise <img> : une icône cassée est pire que pas de logo.
 *   3. l'image porte un attribut alt (le nom de la banque) et des dimensions
 *      EXPLICITES en attributs width/height — Outlook ignore le dimensionnement
 *      par CSS, et sans dimensions la mise en page saute pendant le chargement.
 *      Ces dimensions sont lues dans le fichier lui-même : jamais devinées, donc
 *      jamais déformantes.
 *   4. tout ce qui n'est pas certain fait retomber sur le bandeau texte seul :
 *      logo absent, hors des dossiers autorisés, disparu du disque, format
 *      douteux, en-tête illisible. Le repli est la règle, pas l'exception.
 */

/** Logo prêt à poser dans le bandeau : adresse absolue et dimensions affichées. */
interface LogoEmail {
  /** URL absolue https, telle qu'elle partira dans le src. */
  src: string;
  width: number;
  height: number;
}

/**
 * Formats retenus pour l'e-mail. Le téléversement (lib/uploads.ts) en accepte
 * davantage, mais :
 *   • SVG   : supprimé par Gmail et par Outlook (lib/pdf.ts le refuse déjà aussi) ;
 *   • WebP  : ignoré par Outlook pour Windows.
 * Un logo dans l'un de ces deux formats ne casse rien : on retombe sur le texte.
 */
const EXTENSIONS_LOGO_EMAIL = new Set([".png", ".jpg", ".jpeg", ".gif"]);

/** Encombrement maximal du logo dans le bandeau, en pixels CSS. */
const LOGO_HAUTEUR_MAX = 44;
const LOGO_LARGEUR_MAX = 200;

/** En-tête suffisant pour lire les dimensions des trois formats retenus. */
const OCTETS_ENTETE = 256 * 1024;

/** Le fichier est relu au plus une fois par minute (envois en série). */
const TTL_LOGO_MS = 60_000;

let cacheLogo: { cle: string; valeur: LogoEmail | null; expire: number } | null = null;

/** Un seul avertissement par processus : ce n'est pas une panne, c'est un réglage. */
let baseNonPubliqueSignalee = false;

/**
 * Racine publique utilisable DANS UNE IMAGE, ou null.
 *
 * Plus stricte que baseUrlPublique() : pour un lien, « http://localhost:4100/… »
 * est seulement inutilisable ; pour une image, c'est une icône cassée dans toutes
 * les boîtes du monde. On exige donc https ET un hôte qui ne soit pas la machine
 * du serveur. Une valeur sans schéma (« ekbanking.fr ») est rejetée par new URL().
 */
function racineImagePublique(): string | null {
  const base = baseUrlPublique();
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const hote = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hote === "localhost" || hote === "127.0.0.1" || hote === "::1" || hote.endsWith(".local")) {
    return null;
  }
  return base.replace(/\/+$/, "");
}

/**
 * Résout l'URL enregistrée en administration vers un fichier du disque.
 *
 * Même liste blanche que lib/pdf.ts : seuls /uploads/ et /shared/img/ sont
 * acceptés, et le nom doit être un nom de fichier simple (toute traversée « ../ »
 * ou tout sous-dossier est refusé). Conséquence VOULUE : une URL absolue vers un
 * tiers (« https://exemple.net/logo.png ») est refusée — elle ferait fuiter à ce
 * tiers l'adresse IP et l'heure d'ouverture de chaque client de la banque.
 */
function situerLogo(url: string): { fichier: string; chemin: string } | null {
  const table: ReadonlyArray<readonly [string, string]> = [
    ["/uploads/", UPLOADS_DIR],
    ["/shared/img/", path.join(SHARED_DIR, "img")],
  ];
  for (const [prefixe, racine] of table) {
    if (!url.startsWith(prefixe)) continue;
    const reste = url.slice(prefixe.length);
    const nom = path.basename(reste);
    if (nom !== reste || nom === "" || nom === "." || nom === "..") return null;
    if (!EXTENSIONS_LOGO_EMAIL.has(path.extname(nom).toLowerCase())) return null;
    // Le nom est encodé pour l'URL, jamais pour le disque.
    return { fichier: path.join(racine, nom), chemin: `${prefixe}${encodeURIComponent(nom)}` };
  }
  return null;
}

/**
 * Dimensions réelles d'une image PNG, GIF ou JPEG, lues dans son en-tête.
 * Renvoie null si l'en-tête n'est pas reconnu : on préfère ne pas afficher
 * d'image plutôt que d'en afficher une aux proportions inventées.
 */
function dimensionsImage(buf: Buffer): { w: number; h: number } | null {
  // PNG : signature 8 octets, puis le bloc IHDR (largeur et hauteur en big-endian).
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF : « GIF87a » / « GIF89a », puis largeur et hauteur en little-endian.
  if (buf.length >= 10 && buf.toString("latin1", 0, 3) === "GIF") {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // JPEG : parcours des segments jusqu'au SOF, qui porte les dimensions.
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) return null; // flux désynchronisé : on renonce
      let marqueur = buf[i + 1] as number;
      // Les octets de bourrage 0xFF se répètent avant le vrai marqueur.
      while (marqueur === 0xff && i + 2 < buf.length) {
        i += 1;
        marqueur = buf[i + 1] as number;
      }
      // Marqueurs sans charge utile, et début des données compressées.
      if (marqueur === 0x01 || (marqueur >= 0xd0 && marqueur <= 0xd7)) {
        i += 2;
        continue;
      }
      if (marqueur === 0xd9 || marqueur === 0xda) return null;
      const taille = buf.readUInt16BE(i + 2);
      if (taille < 2) return null;
      const estSOF =
        marqueur >= 0xc0 && marqueur <= 0xcf && marqueur !== 0xc4 && marqueur !== 0xc8 && marqueur !== 0xcc;
      if (estSOF) {
        if (i + 9 > buf.length) return null;
        return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      }
      i += 2 + taille;
    }
    return null;
  }
  return null;
}

/** Lit l'en-tête du fichier sans jamais charger les 4 Mo autorisés au téléversement. */
async function lireEntete(fichier: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await fs.open(fichier, "r");
    const buf = Buffer.alloc(OCTETS_ENTETE);
    const { bytesRead } = await handle.read(buf, 0, OCTETS_ENTETE, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Logo réellement affichable dans un e-mail, ou null (bandeau texte seul).
 * NE LÈVE JAMAIS : une image introuvable ne doit pas empêcher un courrier de partir.
 */
async function logoPourEmail(brut: string | null | undefined): Promise<LogoEmail | null> {
  const logoUrl = (brut ?? "").trim();
  if (!logoUrl) return null;

  const base = racineImagePublique();
  if (!base) {
    if (!baseNonPubliqueSignalee) {
      baseNonPubliqueSignalee = true;
      console.warn(
        "[mailer] Un logo est configuré mais PUBLIC_BASE_URL n'est pas une adresse https " +
          "publique : les e-mails partent avec le nom de la banque en texte, sans image. " +
          "C'est le comportement voulu — une adresse locale donnerait une image cassée."
      );
    }
    return null;
  }

  const cle = `${base}|${logoUrl}`;
  const maintenant = Date.now();
  if (cacheLogo && cacheLogo.cle === cle && cacheLogo.expire > maintenant) return cacheLogo.valeur;

  let valeur: LogoEmail | null = null;
  const place = situerLogo(logoUrl);
  if (place) {
    const entete = await lireEntete(place.fichier);
    const taille = entete ? dimensionsImage(entete) : null;
    if (taille && taille.w > 0 && taille.h > 0) {
      // Réduction proportionnelle, jamais d'agrandissement (un logo agrandi est flou).
      const facteur = Math.min(1, LOGO_HAUTEUR_MAX / taille.h, LOGO_LARGEUR_MAX / taille.w);
      valeur = {
        src: `${base}${place.chemin}`,
        width: Math.max(1, Math.round(taille.w * facteur)),
        height: Math.max(1, Math.round(taille.h * facteur)),
      };
    }
  }

  cacheLogo = { cle, valeur, expire: maintenant + TTL_LOGO_MS };
  return valeur;
}

/**
 * Bandeau de marque : le logo À CÔTÉ du nom, jamais à sa place (voir la règle 1).
 *
 * Le logo est posé sur une pastille BLANCHE et non sur le vert du bandeau : le
 * logo livré par défaut est lui-même vert foncé #213A38 — exactement la couleur
 * du bandeau — et il disparaîtrait. Le fond blanc est par ailleurs celui sur
 * lequel ce même fichier est déjà imprimé dans les PDF : un logo lisible sur le
 * papier l'est sur la pastille.
 *
 * Si l'image est bloquée par la messagerie, il reste une pastille blanche portant
 * le texte de remplacement, et le nom de la banque en toutes lettres à côté.
 */
function bandeauMarque(marque: string, logo: LogoEmail | null): string {
  const police = "font-family:Arial,Helvetica,sans-serif;";
  const nom =
    `<span style="${police}font-size:19px;font-weight:700;letter-spacing:0.04em;color:#FFFFFF;">` +
    `${echapper(marque)}</span>`;

  if (!logo) {
    return `<tr><td style="background:${VERT_BANQUE};padding:22px 28px;${police}">${nom}</td></tr>`;
  }

  return `<tr><td style="background:${VERT_BANQUE};padding:18px 28px;${police}">
          <table role="presentation" border="0" cellpadding="0" cellspacing="0"><tr>
            <td valign="middle" style="background:#FFFFFF;border-radius:8px;padding:7px 10px;line-height:0;font-size:0;">
              <img src="${echapper(logo.src)}" width="${logo.width}" height="${logo.height}" alt="${echapper(marque)}" border="0"
                   style="display:block;width:${logo.width}px;height:${logo.height}px;border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic;" />
            </td>
            <td valign="middle" style="padding-left:14px;">${nom}</td>
          </tr></table>
        </td></tr>`;
}

// ─────────────────────────────────────────────────────────────
// Gabarit HTML
// ─────────────────────────────────────────────────────────────

const STYLE_PARAGRAPHE = `margin:0 0 16px;font-size:15px;line-height:1.6;color:${ENCRE};`;
const STYLE_TITRE = `margin:0 0 18px;font-size:20px;line-height:1.35;color:${VERT_BANQUE};`;
const STYLE_SOUS_TITRE = `margin:24px 0 10px;font-size:16px;line-height:1.4;color:${VERT_BANQUE};`;
const STYLE_LIEN = `color:${VERT_CLAIR};text-decoration:underline;`;
const STYLE_BOUTON =
  `display:inline-block;padding:13px 26px;border-radius:8px;background:${VERT_BANQUE};` +
  `color:#FFFFFF;font-size:15px;font-weight:600;text-decoration:none;`;
const STYLE_LISTE = `margin:0 0 16px 0;padding:0 0 0 20px;font-size:15px;line-height:1.6;color:${ENCRE};`;
const STYLE_DISCRET = `margin:0 0 16px;font-size:13px;line-height:1.6;color:${ENCRE_DOUCE};`;

interface EnveloppeOptions {
  marque: string;
  /** Corps déjà en HTML : c'est lui qui porte le titre, les paragraphes, le bouton. */
  corpsHtml: string;
  pied: string;
  /** Logo du bandeau, déjà résolu. Absent ou null = bandeau texte seul. */
  logo?: LogoEmail | null;
}

/** Enveloppe commune : bandeau de marque, corps, pied de page. */
function enveloppe(options: EnveloppeOptions): string {
  const { marque, corpsHtml, pied, logo } = options;
  return `<!doctype html>
<html lang="fr">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${echapper(marque)}</title></head>
<body style="margin:0;padding:0;background:${FOND};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${FOND};padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E1E6E4;">
        ${bandeauMarque(marque, logo ?? null)}
        <tr><td style="padding:28px;font-family:Arial,Helvetica,sans-serif;">
          ${corpsHtml}
        </td></tr>
        <tr><td style="padding:18px 28px;border-top:1px solid #E1E6E4;font-family:Arial,Helvetica,sans-serif;">
          <p style="margin:0;font-size:12px;line-height:1.6;color:${ENCRE_DOUCE};">${echapper(pied)}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

interface GabaritOptions {
  marque: string;
  titre: string;
  /** Paragraphes de corps, en texte brut : ils sont échappés avant insertion. */
  paragraphes: string[];
  bouton?: { label: string; href: string };
  /** Mention discrète en pied de message. */
  pied: string;
  /** Logo du bandeau, déjà résolu (logoPourEmail). Absent = bandeau texte seul. */
  logo?: LogoEmail | null;
}

/**
 * Gabarit HTML sobre aux couleurs de la banque, avec son repli texte brut.
 * Tableaux et styles en ligne : c'est le seul balisage que les clients de
 * messagerie rendent de façon fiable (Outlook ignore une bonne part du CSS).
 *
 * ⚠️ Cette forme-ci prend du TEXTE BRUT et l'échappe. Les modèles éditables, eux,
 * passent par rendreModele() : leur corps est du HTML écrit par l'administrateur.
 */
export function gabaritEmail(options: GabaritOptions): { html: string; text: string } {
  const { marque, titre, paragraphes, bouton, pied, logo } = options;

  const corpsHtml =
    `<h1 style="${STYLE_TITRE}">${echapper(titre)}</h1>` +
    paragraphes.map((p) => `<p style="${STYLE_PARAGRAPHE}">${echapper(p)}</p>`).join("") +
    (bouton
      ? `<p style="margin:24px 0;">
         <a href="${echapper(bouton.href)}" style="${STYLE_BOUTON}">${echapper(bouton.label)}</a>
       </p>
       <p style="${STYLE_DISCRET}">
         Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br />
         <span style="word-break:break-all;color:${VERT_CLAIR};">${echapper(bouton.href)}</span>
       </p>`
      : "");

  // Repli texte : certains clients (et beaucoup de filtres anti-spam) ne lisent
  // que celui-ci. Il porte la même information, lien compris.
  const text = [
    marque,
    "",
    titre,
    "",
    ...paragraphes,
    ...(bouton ? ["", `${bouton.label} : ${bouton.href}`] : []),
    "",
    pied,
  ].join("\n");

  return { html: enveloppe({ marque, corpsHtml, pied, logo }), text };
}

/**
 * Retire d'un HTML rédigé dans l'administration tout ce qui pourrait s'exécuter.
 *
 * Un modèle n'est censé contenir que de la mise en forme. Ce nettoyage protège
 * deux choses : le client de messagerie du destinataire, et l'aperçu affiché dans
 * le back-office (qui reste par ailleurs cantonné à une iframe sandbox).
 *
 * ⚠️ S'APPLIQUE AU GABARIT, AVANT SUBSTITUTION DES VARIABLES — jamais après.
 * Après substitution, la valeur d'une variable est déjà échappée : elle ne peut
 * plus produire de balise, mais elle peut contenir des suites de caractères que
 * ces expressions mordraient à tort. Un prénom valant « <img src=x onerror=… > »
 * devenait ainsi « &lt;img src=x&gt;… » puis se faisait amputer de la fin de la
 * ligne par le filtre des attributs « on… », emportant la balise fermante avec.
 */
function nettoyerHtml(html: string): string {
  return html
    .replace(/<\s*script[\s\S]*?<\s*\/\s*script\s*>/gi, "")
    .replace(/<\s*script\b[^>]*>/gi, "")
    .replace(/<\s*iframe[\s\S]*?<\s*\/\s*iframe\s*>/gi, "")
    .replace(/<\s*iframe\b[^>]*>/gi, "")
    .replace(/<\s*object[\s\S]*?<\s*\/\s*object\s*>/gi, "")
    .replace(/<\s*embed\b[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "")
    .replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, "")
    .replace(/javascript\s*:/gi, "");
}

/** Applique un style en ligne aux balises qui n'en portent pas (les clients de
 *  messagerie ignorent les feuilles de style : sans cela, rien ne se voit). */
function styleParDefaut(html: string, balise: string, style: string): string {
  const re = new RegExp(`<${balise}(\\s[^>]*)?>`, "gi");
  return html.replace(re, (tag: string, attrs?: string) => {
    if (attrs && /\sstyle\s*=/i.test(attrs)) return tag;
    return `<${balise}${attrs ?? ""} style="${style}">`;
  });
}

/**
 * Habille un corps de modèle : l'administrateur écrit du HTML simple
 * (`<p>`, `<h1>`, `<a>`, `<ul>`), la mise en forme de la banque est appliquée ici.
 * Un lien portant class="bouton" devient le bouton vert du gabarit.
 */
function embellirCorps(html: string): string {
  let sortie = html;
  sortie = sortie.replace(/<a(\s[^>]*)>/gi, (tag: string, attrs: string) => {
    if (/\sstyle\s*=/i.test(attrs)) return tag;
    const estBouton = /class\s*=\s*["'][^"']*\bbouton\b/i.test(attrs);
    return `<a${attrs} style="${estBouton ? STYLE_BOUTON : STYLE_LIEN}">`;
  });
  sortie = styleParDefaut(sortie, "h1", STYLE_TITRE);
  sortie = styleParDefaut(sortie, "h2", STYLE_SOUS_TITRE);
  sortie = styleParDefaut(sortie, "h3", STYLE_SOUS_TITRE);
  sortie = styleParDefaut(sortie, "p", STYLE_PARAGRAPHE);
  sortie = styleParDefaut(sortie, "ul", STYLE_LISTE);
  sortie = styleParDefaut(sortie, "ol", STYLE_LISTE);
  return sortie;
}

/** Repli texte brut d'un corps HTML (liens conservés, balises retirées). */
function htmlEnTexte(html: string): string {
  return html
    .replace(/<\s*a\b[^>]*href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\s*\/\s*a\s*>/gi, "$2 : $1")
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|h1|h2|h3|li|tr|table)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ─────────────────────────────────────────────────────────────
// Catalogue des modèles d'e-mails
// ─────────────────────────────────────────────────────────────

export interface VariableModele {
  cle: string;
  description: string;
  /** Valeur d'exemple, utilisée par l'aperçu et par l'e-mail d'essai. */
  exemple: string;
}

export interface ModeleCatalogue {
  cle: string;
  libelle: string;
  description: string;
  /**
   * Un modèle « essentiel » ne peut être ni désactivé, ni débrayé par
   * l'interrupteur d'événement : sans lui, un parcours client est cassé.
   */
  essentiel: boolean;
  /** Valeur de l'interrupteur quand l'admin n'a rien choisi. */
  actifParDefaut: boolean;
  sujet: string;
  corpsHtml: string;
  variables: VariableModele[];
  /**
   * Variables SANS LESQUELLES le message ne remplit plus sa fonction. Le corps
   * enregistré depuis l'administration est refusé s'il n'en cite pas une : sans
   * {{lien}}, la confirmation d'adresse part sans lien de confirmation et plus
   * personne ne peut valider son adresse — la protection « modèle essentiel »
   * se contournerait sinon en supprimant la variable au lieu de décocher la case.
   */
  variablesRequises: string[];
}

/** Variables présentes dans TOUS les modèles, injectées automatiquement. */
const VARIABLES_COMMUNES: VariableModele[] = [
  { cle: "marque", description: "Nom de la banque (réglé dans « Site web »)", exemple: "EKBANKING" },
  { cle: "date", description: "Date et heure du jour", exemple: "07/08/2026 14:32" },
];

/**
 * Catalogue de référence. La table EmailTemplate est remplie à partir d'ici par
 * le seed ; l'administrateur peut ensuite éditer sujet et corps sans jamais être
 * écrasé. Ajouter une entrée ici + relancer le seed suffit à créer un modèle.
 */
export const EMAIL_MODELES: ModeleCatalogue[] = [
  {
    cle: "verification_email",
    libelle: "Confirmation de l'adresse email (inscription)",
    description:
      "Envoyé juste après une demande d'ouverture de compte. C'est le seul e-mail indispensable " +
      "au parcours : il ne peut être ni désactivé, ni débrayé.",
    essentiel: true,
    actifParDefaut: true,
    sujet: "{{marque}} — confirmez votre adresse email",
    corpsHtml: `<h1>Confirmez votre adresse email</h1>
<p>Bonjour {{prenom}},</p>
<p>Votre demande d'ouverture de compte chez {{marque}} a bien été reçue. Avant qu'un conseiller ne l'examine, confirmez que cette adresse email vous appartient.</p>
<p>Ce lien est valable 24 heures.</p>
<p>Si vous n'êtes à l'origine d'aucune demande, ignorez ce message : aucun compte ne sera ouvert à votre nom sans cette confirmation.</p>
<p style="margin:24px 0;"><a href="{{lien}}" class="bouton">Confirmer mon adresse</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#5A6663;">Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br /><span style="word-break:break-all;color:#3F7A6E;">{{lien}}</span></p>`,
    variablesRequises: ["lien"],
    variables: [
      { cle: "prenom", description: "Prénom du demandeur", exemple: "Awa" },
      { cle: "email", description: "Adresse à confirmer", exemple: "awa.diallo@exemple.fr" },
      {
        cle: "lien",
        description: "Lien de confirmation (valable 24 h)",
        exemple: "https://ekbanking.onrender.com/app/verify.html?token=exemple",
      },
    ],
  },
  {
    cle: "compte_ouvert",
    libelle: "Compte ouvert (dossier validé)",
    description: "Envoyé quand un administrateur valide une demande d'ouverture de compte.",
    essentiel: false,
    actifParDefaut: true,
    sujet: "{{marque}} — votre compte est ouvert",
    corpsHtml: `<h1>Votre compte est ouvert</h1>
<p>Bonjour {{prenom}},</p>
<p>Votre dossier a été examiné et validé. Votre compte est désormais actif.</p>
<ul>
  <li>Numéro de compte : {{numeroCompte}}</li>
  <li>IBAN : {{iban}}</li>
  <li>Devise : {{devise}}</li>
</ul>
<p style="margin:24px 0;"><a href="{{lienEspace}}" class="bouton">Accéder à mon espace</a></p>`,
    variablesRequises: [],
    variables: [
      { cle: "prenom", description: "Prénom du titulaire", exemple: "Awa" },
      { cle: "numeroCompte", description: "Numéro du compte ouvert", exemple: "EK2437933322" },
      { cle: "iban", description: "IBAN attribué", exemple: "FR7630006000011234567890189" },
      { cle: "devise", description: "Devise du compte", exemple: "EUR" },
      {
        cle: "lienEspace",
        description: "Lien vers l'espace client",
        exemple: "https://ekbanking.onrender.com/app/login.html",
      },
    ],
  },
  {
    cle: "virement_execute",
    libelle: "Virement exécuté",
    description:
      "Envoyé une fois le virement effectivement exécuté. N'envoyez pas d'e-mail à chaque étape " +
      "intermédiaire : le client serait noyé, et son activité bancaire s'étalerait dans sa boîte.",
    essentiel: false,
    actifParDefaut: true,
    sujet: "{{marque}} — virement de {{montant}} {{devise}} exécuté",
    corpsHtml: `<h1>Votre virement a été exécuté</h1>
<p>Bonjour {{prenom}},</p>
<p>Le virement suivant a été exécuté le {{date}}.</p>
<ul>
  <li>Montant : {{montant}} {{devise}}</li>
  <li>Bénéficiaire : {{beneficiaire}}</li>
  <li>Référence : {{reference}}</li>
</ul>
<p>Le détail de l'opération est consultable dans votre espace client.</p>
<p style="margin:24px 0;"><a href="{{lienEspace}}" class="bouton">Voir mes opérations</a></p>`,
    variablesRequises: [],
    variables: [
      { cle: "prenom", description: "Prénom du donneur d'ordre", exemple: "Awa" },
      { cle: "montant", description: "Montant du virement", exemple: "1 250,00" },
      { cle: "devise", description: "Devise du compte débité", exemple: "EUR" },
      { cle: "beneficiaire", description: "Nom du bénéficiaire", exemple: "Société Kouassi" },
      { cle: "reference", description: "Référence de l'opération", exemple: "VIR-2026-000418" },
      {
        cle: "lienEspace",
        description: "Lien vers l'espace client",
        exemple: "https://ekbanking.onrender.com/app/login.html",
      },
    ],
  },
  {
    cle: "virement_rejete",
    libelle: "Virement rejeté",
    description: "Envoyé quand un administrateur refuse un virement. Le motif est repris tel quel.",
    essentiel: false,
    actifParDefaut: true,
    sujet: "{{marque}} — virement de {{montant}} {{devise}} refusé",
    corpsHtml: `<h1>Votre virement n'a pas été exécuté</h1>
<p>Bonjour {{prenom}},</p>
<p>Le virement suivant, demandé le {{date}}, n'a pas pu être exécuté.</p>
<ul>
  <li>Montant : {{montant}} {{devise}}</li>
  <li>Bénéficiaire : {{beneficiaire}}</li>
  <li>Référence : {{reference}}</li>
</ul>
<p>Motif : {{motif}}</p>
<p>Aucun montant n'a été débité de votre compte. Vous pouvez soumettre une nouvelle demande depuis votre espace client.</p>
<p style="margin:24px 0;"><a href="{{lienEspace}}" class="bouton">Accéder à mon espace</a></p>`,
    variablesRequises: [],
    variables: [
      { cle: "prenom", description: "Prénom du donneur d'ordre", exemple: "Awa" },
      { cle: "montant", description: "Montant du virement refusé", exemple: "1 250,00" },
      { cle: "devise", description: "Devise du compte débité", exemple: "EUR" },
      { cle: "beneficiaire", description: "Nom du bénéficiaire", exemple: "Société Kouassi" },
      { cle: "reference", description: "Référence de l'opération", exemple: "VIR-2026-000418" },
      {
        cle: "motif",
        description: "Motif du refus saisi par l'administrateur",
        exemple: "Justificatif d'origine des fonds manquant.",
      },
      {
        cle: "lienEspace",
        description: "Lien vers l'espace client",
        exemple: "https://ekbanking.onrender.com/app/login.html",
      },
    ],
  },
  {
    cle: "carte_activee",
    libelle: "Carte activée",
    description: "Envoyé quand une carte virtuelle est délivrée et activée.",
    essentiel: false,
    actifParDefaut: true,
    sujet: "{{marque}} — votre carte est active",
    corpsHtml: `<h1>Votre carte est active</h1>
<p>Bonjour {{prenom}},</p>
<p>Votre demande de carte a été acceptée. Votre carte {{typeCarte}} se terminant par {{derniersChiffres}} est active.</p>
<p>Le numéro complet et le cryptogramme sont consultables uniquement depuis votre espace client. {{marque}} ne vous les demandera jamais par email ni par téléphone.</p>
<p style="margin:24px 0;"><a href="{{lienEspace}}" class="bouton">Voir ma carte</a></p>`,
    variablesRequises: [],
    variables: [
      { cle: "prenom", description: "Prénom du titulaire", exemple: "Awa" },
      { cle: "typeCarte", description: "Type de carte", exemple: "virtuelle" },
      { cle: "derniersChiffres", description: "Quatre derniers chiffres", exemple: "5946" },
      {
        cle: "lienEspace",
        description: "Lien vers l'espace client",
        exemple: "https://ekbanking.onrender.com/app/login.html",
      },
    ],
  },
  {
    cle: "securite_alerte",
    libelle: "Alerte de sécurité",
    description:
      "Envoyé lors d'un événement sensible sur le compte (connexion inhabituelle, changement de " +
      "mot de passe, réarmement de la double authentification).",
    essentiel: false,
    actifParDefaut: true,
    sujet: "{{marque}} — alerte de sécurité sur votre compte",
    corpsHtml: `<h1>Alerte de sécurité</h1>
<p>Bonjour {{prenom}},</p>
<p>Un événement de sécurité a été enregistré sur votre compte le {{date}}.</p>
<ul>
  <li>Événement : {{evenement}}</li>
  <li>Appareil : {{appareil}}</li>
  <li>Adresse IP : {{adresseIp}}</li>
</ul>
<p>Si vous êtes à l'origine de cette action, aucune démarche n'est nécessaire. Dans le cas contraire, changez votre mot de passe immédiatement et contactez votre conseiller.</p>
<p style="margin:24px 0;"><a href="{{lienEspace}}" class="bouton">Sécuriser mon compte</a></p>`,
    variablesRequises: [],
    variables: [
      { cle: "prenom", description: "Prénom du titulaire", exemple: "Awa" },
      {
        cle: "evenement",
        description: "Nature de l'événement",
        exemple: "Connexion depuis un nouvel appareil",
      },
      { cle: "appareil", description: "Appareil utilisé", exemple: "Chrome sur Windows" },
      { cle: "adresseIp", description: "Adresse IP d'origine", exemple: "196.49.12.7" },
      {
        cle: "lienEspace",
        description: "Lien vers l'espace client",
        exemple: "https://ekbanking.onrender.com/app/login.html",
      },
    ],
  },
];

const CLES_MODELES: string[] = EMAIL_MODELES.map((m) => m.cle);

export function estModeleConnu(cle: string): boolean {
  return CLES_MODELES.includes(cle);
}

export function modeleCatalogue(cle: string): ModeleCatalogue | undefined {
  return EMAIL_MODELES.find((m) => m.cle === cle);
}

/** Variables d'un modèle, communes comprises — pour l'aide affichée dans l'admin. */
export function variablesDuModele(cle: string): VariableModele[] {
  const modele = modeleCatalogue(cle);
  if (!modele) return VARIABLES_COMMUNES;
  return [...modele.variables, ...VARIABLES_COMMUNES];
}

/**
 * Variables INDISPENSABLES que le corps fourni ne cite pas.
 *
 * Sert à refuser un enregistrement qui casserait le parcours : un
 * « verification_email » sans {{lien}} part sans lien de confirmation, et plus
 * aucun client ne peut valider son adresse. Renvoie la liste vide pour un modèle
 * inconnu (l'appelant a déjà répondu 404) ou sans exigence.
 */
export function variablesRequisesAbsentes(cle: string, corpsHtml: string): string[] {
  const reference = modeleCatalogue(cle);
  if (!reference) return [];
  return reference.variablesRequises.filter(
    // Le nom vient de NOTRE catalogue (alphanumérique) : rien à échapper ici.
    (nom) => !new RegExp(`\\{\\{\\s*${nom}\\s*\\}\\}`).test(corpsHtml)
  );
}

/** Jeu de variables d'exemple, pour l'aperçu et l'e-mail d'essai. */
export function variablesExemple(cle: string): Record<string, string> {
  const sortie: Record<string, string> = {};
  for (const v of variablesDuModele(cle)) sortie[v.cle] = v.exemple;
  return sortie;
}

// ─────────────────────────────────────────────────────────────
// Rendu et envoi d'un modèle
// ─────────────────────────────────────────────────────────────

const MOTIF_VARIABLE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/** Substitution en TEXTE BRUT (sujet) : aucune balise n'est attendue là. */
function substituerTexte(gabarit: string, variables: Record<string, string>): string {
  return gabarit.replace(MOTIF_VARIABLE, (_m, cle: string) => variables[cle] ?? "");
}

/**
 * Substitution en HTML : la valeur est ÉCHAPPÉE avant insertion.
 * Un client nommé « <b>Awa</b> » ou une référence contenant des chevrons ne peut
 * donc pas injecter de balise dans l'e-mail, ni dans l'aperçu du back-office.
 */
function substituerHtml(gabarit: string, variables: Record<string, string>): string {
  return gabarit.replace(MOTIF_VARIABLE, (_m, cle: string) => {
    const valeur = variables[cle];
    return valeur === undefined ? "" : echapper(valeur);
  });
}

/** Identité de marque telle qu'elle apparaît dans le bandeau des e-mails. */
export interface MarqueEmail {
  /** Nom affiché, lu dans la configuration (jamais une constante). */
  nom: string;
  /** URL du logo TELLE QU'ENREGISTRÉE (/uploads/… ou /shared/img/…), ou null. */
  logoUrl: string | null;
}

/**
 * Marque et logo en UNE SEULE lecture. La colonne logoUrl vient s'ajouter au
 * select existant : afficher le logo ne coûte donc aucune requête de plus.
 *
 * Ne passe pas par getSiteSetting(), qui créerait la ligne : envoyer un courrier
 * n'écrit pas en base. Ne lève jamais — la marque ne doit pas empêcher un envoi.
 */
async function lireMarqueEmail(): Promise<MarqueEmail> {
  try {
    const setting = await prisma.siteSetting.findUnique({
      where: { id: SINGLETON_ID },
      select: { brandPrefix: true, brandSuffix: true, logoUrl: true },
    });
    if (!setting) return { nom: "EKBANKING", logoUrl: null };
    return {
      nom: `${setting.brandPrefix}${setting.brandSuffix}`.trim() || "EKBANKING",
      logoUrl: setting.logoUrl,
    };
  } catch {
    return { nom: "EKBANKING", logoUrl: null };
  }
}

export interface ModeleRendu {
  cle: string;
  sujet: string;
  html: string;
  text: string;
  /** Variables citées par le modèle mais absentes du jeu fourni (aide au débogage). */
  variablesManquantes: string[];
}

function piedDePage(marque: string): string {
  return `${marque} — message automatique, merci de ne pas y répondre. Nous ne vous demanderons jamais votre mot de passe par email.`;
}

/**
 * Rend un modèle SANS RIEN ENVOYER. Utilisé par l'aperçu de l'administration et
 * par envoyerModele(). Ne lève jamais pour cause de variable manquante : une
 * variable inconnue est remplacée par du vide et signalée dans le résultat.
 */
export async function rendreModele(
  cle: string,
  sujetBrut: string,
  corpsBrut: string,
  variables: Record<string, unknown>,
  /** Marque déjà lue par l'appelant : évite une seconde requête sur la même ligne. */
  marqueForcee?: MarqueEmail
): Promise<ModeleRendu> {
  const identite = marqueForcee ?? (await lireMarqueEmail());
  const marque = identite.nom;
  // Résolu ici et non dans enveloppe() : la résolution touche le disque, elle a
  // sa place dans une fonction déjà asynchrone, pas dans un assembleur de HTML.
  const logo = await logoPourEmail(identite.logoUrl);

  const valeurs: Record<string, string> = { marque, date: new Date().toLocaleString("fr-FR") };
  for (const [k, v] of Object.entries(variables)) {
    if (v === null || v === undefined) continue;
    valeurs[k] = String(v);
  }

  const manquantes = new Set<string>();
  for (const source of [sujetBrut, corpsBrut]) {
    for (const m of source.matchAll(MOTIF_VARIABLE)) {
      const nom = m[1] as string;
      if (valeurs[nom] === undefined) manquantes.add(nom);
    }
  }

  // Ordre imposé : on nettoie le GABARIT, puis on substitue (valeurs échappées),
  // puis on habille. Voir l'avertissement de nettoyerHtml().
  const sujet = substituerTexte(sujetBrut, valeurs).trim() || marque;
  const corps = embellirCorps(
    // Dernier filet APRÈS substitution : une variable valant « javascript:… » ne
    // contient aucun caractère à échapper et se glisserait donc telle quelle dans
    // un href. Les clients de messagerie la refusent, l'aperçu est en iframe
    // sandbox — mais on ne laisse pas une URL exécutable traverser deux couches.
    substituerHtml(nettoyerHtml(corpsBrut), valeurs).replace(/javascript\s*:/gi, "")
  );
  const pied = piedDePage(marque);

  return {
    cle,
    sujet,
    html: enveloppe({ marque, corpsHtml: corps, pied, logo }),
    text: `${marque}\n\n${htmlEnTexte(corps)}\n\n${pied}`,
    variablesManquantes: [...manquantes],
  };
}

/** Modèle tel qu'il sera envoyé : ligne de la base, ou entrée du catalogue en repli. */
export interface ModeleEffectif {
  cle: string;
  libelle: string;
  sujet: string;
  corpsHtml: string;
  actif: boolean;
  /** Vrai si le modèle vient du catalogue (aucune ligne en base — seed non passé). */
  parDefaut: boolean;
}

async function lireModele(cle: string): Promise<ModeleEffectif | null> {
  const reference = modeleCatalogue(cle);
  try {
    const ligne = await prisma.emailTemplate.findUnique({ where: { cle } });
    if (ligne) {
      return {
        cle: ligne.cle,
        libelle: ligne.libelle,
        sujet: ligne.sujet,
        corpsHtml: ligne.corpsHtml,
        actif: ligne.actif,
        parDefaut: false,
      };
    }
  } catch {
    /* base injoignable : on retombe sur le catalogue */
  }
  if (!reference) return null;
  return {
    cle: reference.cle,
    libelle: reference.libelle,
    sujet: reference.sujet,
    corpsHtml: reference.corpsHtml,
    actif: true,
    parDefaut: true,
  };
}

/** Normalise la colonne emailEvents en table de booléens. */
function lireEmailEvents(brut: unknown): Record<string, boolean> {
  const sortie: Record<string, boolean> = {};
  if (!brut || typeof brut !== "object" || Array.isArray(brut)) return sortie;
  for (const [cle, valeur] of Object.entries(brut as Record<string, unknown>)) {
    if (typeof valeur === "boolean" && estModeleConnu(cle)) sortie[cle] = valeur;
  }
  return sortie;
}

/**
 * L'interrupteur PAR TYPE d'e-mail. Un modèle « essentiel » est toujours actif :
 * couper la confirmation d'adresse casserait l'inscription elle-même.
 */
export function evenementEmailActif(events: Record<string, boolean>, cle: string): boolean {
  const reference = modeleCatalogue(cle);
  if (reference?.essentiel) return true;
  const choix = events[cle];
  if (typeof choix === "boolean") return choix;
  return reference?.actifParDefaut ?? true;
}

/** Lit les interrupteurs par type d'e-mail. Ne lève jamais. */
export async function lireInterrupteursEmail(): Promise<Record<string, boolean>> {
  try {
    const setting = await prisma.siteSetting.findUnique({
      where: { id: SINGLETON_ID },
      select: { emailEvents: true },
    });
    return lireEmailEvents(setting?.emailEvents);
  } catch {
    return {};
  }
}

/**
 * Charge un modèle, y substitue les variables et l'envoie.
 *
 * NE LÈVE JAMAIS. Ne fait RIEN, silencieusement, si : le modèle est inconnu,
 * désactivé, ou si son interrupteur d'événement a été décoché par l'administrateur.
 */
export async function envoyerModele(
  cle: string,
  destinataire: string,
  variables: Record<string, unknown> = {}
): Promise<ResultatEnvoi> {
  try {
    const modele = await lireModele(cle);
    if (!modele) return { envoye: false, raison: `modèle « ${cle} » inconnu` };

    const events = await lireInterrupteursEmail();
    if (!evenementEmailActif(events, cle)) {
      return { envoye: false, raison: `envoi « ${cle} » désactivé dans la configuration` };
    }
    if (!modele.actif) {
      return { envoye: false, raison: `modèle « ${cle} » désactivé` };
    }

    const rendu = await rendreModele(cle, modele.sujet, modele.corpsHtml, variables);
    return await envoyerEmail({
      to: destinataire,
      subject: rendu.sujet,
      html: rendu.html,
      text: rendu.text,
    });
  } catch (err) {
    const raison = err instanceof Error ? err.message : String(err);
    console.warn(`[mailer] Modèle « ${cle} » abandonné — ${raison}`);
    return { envoye: false, raison };
  }
}

/**
 * Courrier de vérification d'adresse. Renvoie l'indicateur d'envoi ;
 * l'appelant ne doit RIEN en déduire dans sa réponse HTTP (ne pas révéler
 * au visiteur si l'infrastructure d'envoi fonctionne ou non).
 *
 * ⚠️ Cet e-mail est le SEUL indispensable au parcours d'inscription. Il passe par
 * le modèle « verification_email » pour que l'administrateur puisse le retoucher,
 * mais si ce modèle est absent (base neuve, seed non passé) ou illisible, on
 * retombe sur la version écrite en dur ci-dessous — le courrier part dans tous
 * les cas, exactement comme avant l'arrivée des modèles.
 */
export async function envoyerEmailVerification(
  destinataire: string,
  prenom: string,
  token: string
): Promise<ResultatEnvoi> {
  const identite = await lireMarqueEmail();
  const marque = identite.nom;
  const lien = lienVerification(token);

  try {
    const modele = await lireModele("verification_email");
    if (modele && modele.actif) {
      const rendu = await rendreModele(
        "verification_email",
        modele.sujet,
        modele.corpsHtml,
        { prenom, email: destinataire, lien },
        identite
      );
      return await envoyerEmail({
        to: destinataire,
        subject: rendu.sujet,
        html: rendu.html,
        text: rendu.text,
      });
    }
  } catch (err) {
    console.warn(
      `[mailer] Modèle « verification_email » inutilisable — ` +
        `${err instanceof Error ? err.message : String(err)}. Repli sur le courrier intégré.`
    );
  }

  const { html, text } = gabaritEmail({
    marque,
    titre: "Confirmez votre adresse email",
    paragraphes: [
      `Bonjour ${prenom},`,
      `Votre demande d'ouverture de compte chez ${marque} a bien été reçue. Avant qu'un conseiller ne l'examine, confirmez que cette adresse email vous appartient.`,
      "Ce lien est valable 24 heures.",
      "Si vous n'êtes à l'origine d'aucune demande, ignorez ce message : aucun compte ne sera ouvert à votre nom sans cette confirmation.",
    ],
    bouton: { label: "Confirmer mon adresse", href: lien },
    pied: piedDePage(marque),
    logo: await logoPourEmail(identite.logoUrl),
  });

  return envoyerEmail({ to: destinataire, subject: `${marque} — confirmez votre adresse email`, html, text });
}

/**
 * E-mail d'essai déclenché depuis l'écran d'administration.
 * Court-circuite les interrupteurs par type (on teste un serveur, pas un réglage)
 * et renvoie l'erreur RÉELLE du serveur d'envoi : c'est la seule information qui
 * permette à l'administrateur de se dépanner seul.
 */
export async function envoyerEmailEssai(destinataire: string): Promise<ResultatEnvoi> {
  const identite = await lireMarqueEmail();
  const marque = identite.nom;
  const etat = await decrireConfigSmtp();

  const { html, text } = gabaritEmail({
    marque,
    titre: "Message d'essai",
    paragraphes: [
      `La configuration d'envoi de ${marque} fonctionne : les e-mails destinés à vos clients partiront par ce serveur.`,
      `Serveur utilisé : ${etat.host ?? "inconnu"} (port ${etat.port ?? "?"}, ` +
        `${etat.secure ? "TLS implicite" : "STARTTLS"}), source de la configuration : ` +
        `${etat.source === "base" ? "administration" : "variables d'environnement"}.`,
      `Envoyé le ${new Date().toLocaleString("fr-FR")}.`,
    ],
    pied: piedDePage(marque),
    logo: await logoPourEmail(identite.logoUrl),
  });

  return envoyerEmail({ to: destinataire, subject: `${marque} — message d'essai`, html, text });
}
