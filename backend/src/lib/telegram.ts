import { prisma } from "./prisma.js";
import { decryptSecret } from "./crypto.js";
import { SINGLETON_ID } from "./siteConfig.js";

/**
 * NOTIFICATIONS TELEGRAM — alertes de l'exploitant, configurées depuis l'admin.
 * ─────────────────────────────────────────────────────────────────────────────
 * Ce module prévient une conversation Telegram quand il se passe quelque chose
 * de notable dans la banque (connexion, virement, décision, carte…).
 *
 * ⚠️ RÈGLE CARDINALE, la même que lib/notifications.ts : une alerte ne doit
 * JAMAIS faire échouer — ni même ralentir — l'opération bancaire qui la
 * déclenche. Un virement ne peut pas être refusé parce que Telegram est en
 * panne, injoignable, ou parce que le jeton a été révoqué. Concrètement :
 *
 *   • envoyerTelegram() ne rejette jamais : toute erreur est avalée ;
 *   • l'appel HTTP est plafonné à 5 secondes (AbortSignal.timeout) ;
 *   • les appelants utilisent notifierTelegram(), qui ne rend jamais la main
 *     sur le réseau : la réponse HTTP du client part sans attendre Telegram.
 *
 * ⚠️ SECRET. Le jeton du bot donne le contrôle total du bot à qui le détient.
 * Il est stocké CHIFFRÉ (SiteSetting.telegramBotTokenEncrypted), n'est jamais
 * renvoyé par l'API, et n'apparaît JAMAIS dans un journal — pas même dans un
 * message d'erreur, alors qu'il fait partie de l'URL appelée : tout texte
 * susceptible d'être journalisé passe par masquerJeton().
 *
 * ⚠️ CONFIDENTIALITÉ. Ces messages voyagent chez un tiers (les serveurs de
 * Telegram) et sortent donc de l'infrastructure de la banque. On n'y met que le
 * strict nécessaire pour comprendre l'événement : jamais de mot de passe, de
 * numéro de carte, d'IBAN complet, de code de validation ni de jeton.
 */

// ─────────────────────────────────────────────────────────────
// Catalogue des événements
// ─────────────────────────────────────────────────────────────

/**
 * Chaque événement est débrayable individuellement depuis l'écran d'administration.
 * Un événement est ACTIF tant qu'il n'a pas été explicitement décoché : une clé
 * absente de telegramEvents vaut donc « actif », ce qui rend l'ajout d'un nouvel
 * événement au catalogue immédiatement opérant sans migration de données.
 */
export const TELEGRAM_EVENEMENTS = [
  { cle: "connexion_client", libelle: "Connexion d'un client", emoji: "🔑" },
  { cle: "inscription", libelle: "Nouvelle demande d'inscription", emoji: "📝" },
  { cle: "virement_cree", libelle: "Virement demandé par un client", emoji: "💸" },
  {
    cle: "virement_decision",
    libelle: "Décision sur un virement (validation, rejet, mise en attente, annulation)",
    emoji: "⚖️",
  },
  { cle: "carte_demandee", libelle: "Demande de carte", emoji: "💳" },
  { cle: "carte_decision", libelle: "Décision sur une carte", emoji: "💳" },
  { cle: "carte_opposition", libelle: "Opposition carte par le titulaire", emoji: "🛑" },
  { cle: "carte_reemise", libelle: "Carte réémise après opposition", emoji: "🔄" },
  {
    cle: "beneficiaire_ajoute",
    libelle: "Carnet de bénéficiaires (ajout, déblocage, blocage)",
    emoji: "👤",
  },
  { cle: "compte_ouvert", libelle: "Ouverture ou refus d'un compte", emoji: "🏦" },
  { cle: "ajustement_solde", libelle: "Ajustement manuel d'un solde", emoji: "🧾" },
  { cle: "connexion_admin", libelle: "Connexion d'un administrateur", emoji: "🛡️" },
  /**
   * ⚠️ L'alerte annonce QU'UN message est arrivé, elle n'en transporte JAMAIS
   * le texte : ces messages partent chez Telegram, hors de l'infrastructure de
   * la banque (voir l'en-tête « CONFIDENTIALITÉ » de ce fichier). Le contenu
   * d'une correspondance entre un titulaire et son conseiller ne sort pas.
   */
  {
    cle: "message_client",
    libelle: "Message d'un client dans la messagerie sécurisée",
    emoji: "💬",
  },
  {
    cle: "securite",
    libelle: "Sécurité (double authentification, suspension, blocage de compte)",
    emoji: "🚨",
  },
] as const;

export type TelegramEvenement = (typeof TELEGRAM_EVENEMENTS)[number]["cle"];

const CLES_EVENEMENTS: string[] = TELEGRAM_EVENEMENTS.map((e) => e.cle);

/** Vrai si la clé fait partie du catalogue (garde des entrées venues de l'API). */
export function estEvenementConnu(cle: string): cle is TelegramEvenement {
  return CLES_EVENEMENTS.includes(cle);
}

function emojiDe(evenement: TelegramEvenement): string {
  return TELEGRAM_EVENEMENTS.find((e) => e.cle === evenement)?.emoji ?? "🔔";
}

// ─────────────────────────────────────────────────────────────
// Lecture de la configuration
// ─────────────────────────────────────────────────────────────

const TIMEOUT_MS = 5_000;

/** Une ligne de message : soit du texte libre, soit un couple « étiquette : valeur ». */
export type LigneTelegram = string | { label: string; valeur: unknown };

interface ConfigTelegram {
  actif: boolean;
  jeton: string | null;
  chatId: string | null;
  events: Record<string, boolean>;
  marque: string;
}

/** Normalise la colonne JSON en table de booléens (toute autre forme est ignorée). */
function lireEvents(brut: unknown): Record<string, boolean> {
  const sortie: Record<string, boolean> = {};
  if (!brut || typeof brut !== "object" || Array.isArray(brut)) return sortie;
  for (const [cle, valeur] of Object.entries(brut as Record<string, unknown>)) {
    if (typeof valeur === "boolean" && estEvenementConnu(cle)) sortie[cle] = valeur;
  }
  return sortie;
}

/**
 * Charge la configuration. Ne crée JAMAIS la ligne singleton (contrairement à
 * getSiteSetting) : une alerte ne doit pas écrire en base pour pouvoir se taire.
 * Renvoie null si la ligne n'existe pas ou si la base est indisponible.
 */
async function lireConfig(): Promise<ConfigTelegram | null> {
  try {
    const setting = await prisma.siteSetting.findUnique({
      where: { id: SINGLETON_ID },
      select: {
        telegramBotTokenEncrypted: true,
        telegramChatId: true,
        telegramEnabled: true,
        telegramEvents: true,
        brandPrefix: true,
        brandSuffix: true,
      },
    });
    if (!setting) return null;
    const marque = `${setting.brandPrefix}${setting.brandSuffix}`.trim() || "OpenBanking";
    return {
      actif: setting.telegramEnabled,
      jeton: decryptSecret(setting.telegramBotTokenEncrypted),
      chatId: setting.telegramChatId?.trim() || null,
      events: lireEvents(setting.telegramEvents),
      marque,
    };
  } catch {
    // Base injoignable : on se tait. L'opération métier, elle, a déjà réussi.
    return null;
  }
}

/** Un événement est actif tant qu'il n'a pas été explicitement décoché. */
function evenementActif(events: Record<string, boolean>, evenement: TelegramEvenement): boolean {
  return events[evenement] !== false;
}

// ─────────────────────────────────────────────────────────────
// Formatage
// ─────────────────────────────────────────────────────────────

/** Échappement du sous-ensemble HTML accepté par Telegram (parse_mode=HTML). */
function echapper(valeur: string): string {
  return valeur.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Retire tout jeton de bot d'un texte destiné aux journaux.
 * Deux filets : la valeur exacte (si on l'a) et la forme générale « /bot<id>:<clé> »,
 * car une erreur réseau peut recracher l'URL appelée telle quelle.
 */
export function masquerJeton(texte: string, jeton?: string | null): string {
  let sortie = texte;
  if (jeton && jeton.length > 4) sortie = sortie.split(jeton).join("«jeton masqué»");
  return sortie.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot«jeton masqué»");
}

/** Assemble le message. Tout ce qui vient de la base est échappé avant insertion. */
function composerMessage(
  evenement: TelegramEvenement,
  titre: string,
  lignes: LigneTelegram[],
  marque: string
): string {
  const entete = `${emojiDe(evenement)} <b>${echapper(titre)}</b>`;
  const corps: string[] = [];

  for (const ligne of lignes.slice(0, 25)) {
    if (typeof ligne === "string") {
      const t = ligne.trim();
      if (t) corps.push(echapper(t));
      continue;
    }
    if (ligne.valeur === null || ligne.valeur === undefined) continue;
    const valeur = String(ligne.valeur).trim();
    if (!valeur) continue;
    corps.push(`<b>${echapper(ligne.label)}</b> : ${echapper(valeur.slice(0, 300))}`);
  }

  const pied = `<i>${echapper(marque)} · ${new Date().toLocaleString("fr-FR")}</i>`;
  return [entete, "", ...corps, "", pied].join("\n").slice(0, 4000);
}

// ─────────────────────────────────────────────────────────────
// Appel HTTP
// ─────────────────────────────────────────────────────────────

export interface ResultatTelegram {
  ok: boolean;
  /** Message d'erreur de Telegram, tel quel : c'est ce qui dépanne l'admin. */
  description?: string;
  status?: number;
}

/**
 * Un seul appel à l'API Telegram, plafonné à 5 secondes.
 * Ne lève jamais : tout échec ressort par { ok: false, description }.
 */
async function appelerSendMessage(
  jeton: string,
  chatId: string,
  texte: string
): Promise<ResultatTelegram> {
  try {
    const reponse = await fetch(`https://api.telegram.org/bot${jeton}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: texte,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      // Une panne de Telegram ne doit pas retenir une requête bancaire.
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const donnees = (await reponse.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
    } | null;

    if (reponse.ok && donnees?.ok === true) return { ok: true };

    // La « description » de Telegram est exactement ce dont l'admin a besoin :
    // « chat not found », « Unauthorized »… On la remonte telle quelle.
    return {
      ok: false,
      status: reponse.status,
      description: masquerJeton(
        typeof donnees?.description === "string" && donnees.description
          ? donnees.description
          : `Réponse inattendue de Telegram (HTTP ${reponse.status}).`,
        jeton
      ),
    };
  } catch (err) {
    const nom = err instanceof Error ? err.name : "";
    if (nom === "TimeoutError" || nom === "AbortError") {
      return {
        ok: false,
        description: `Telegram n'a pas répondu en ${TIMEOUT_MS / 1000} secondes.`,
      };
    }
    const raison = err instanceof Error ? err.message : String(err);
    return { ok: false, description: masquerJeton(raison, jeton) };
  }
}

// ─────────────────────────────────────────────────────────────
// API du module
// ─────────────────────────────────────────────────────────────

/**
 * Envoie une alerte. NE REJETTE JAMAIS et ne renvoie rien : l'appelant n'a
 * aucune décision à prendre selon qu'une alerte est partie ou non.
 *
 * Ne fait RIEN, silencieusement, si : la configuration est absente,
 * l'interrupteur général est à false, le jeton ou le chat id manquent, ou
 * l'événement a été décoché par l'administrateur.
 */
export async function envoyerTelegram(
  evenement: TelegramEvenement,
  titre: string,
  lignes: LigneTelegram[] = []
): Promise<void> {
  let jetonUtilise: string | null = null;
  try {
    const config = await lireConfig();
    if (!config) return;
    if (!config.actif) return;
    if (!config.jeton || !config.chatId) return;
    if (!evenementActif(config.events, evenement)) return;

    jetonUtilise = config.jeton;
    const resultat = await appelerSendMessage(
      config.jeton,
      config.chatId,
      composerMessage(evenement, titre, lignes, config.marque)
    );

    if (!resultat.ok) {
      // Journal EN CLAIR (sans le jeton) : sans cela, un bot révoqué ou un chat
      // id erroné se traduirait par un silence total, impossible à diagnostiquer.
      console.warn(
        `[telegram] Alerte « ${evenement} » non délivrée — ${resultat.description ?? "raison inconnue"}. ` +
          `L'opération bancaire n'est PAS affectée.`
      );
    }
  } catch (err) {
    const raison = err instanceof Error ? err.message : String(err);
    console.warn(
      `[telegram] Alerte « ${evenement} » abandonnée — ${masquerJeton(raison, jetonUtilise)}`
    );
  }
}

/**
 * Déclenche une alerte SANS l'attendre : la requête bancaire poursuit son cours
 * immédiatement, et rien de ce qui se passe ici ne peut la faire échouer.
 *
 * `lignes` accepte une fonction : les lectures nécessaires au message (le nom du
 * client, par exemple) se font alors elles aussi hors du chemin critique.
 */
export function notifierTelegram(
  evenement: TelegramEvenement,
  titre: string,
  lignes: LigneTelegram[] | (() => LigneTelegram[] | Promise<LigneTelegram[]>)
): void {
  void (async () => {
    try {
      const resolues = typeof lignes === "function" ? await lignes() : lignes;
      await envoyerTelegram(evenement, titre, resolues);
    } catch {
      /* Voir l'en-tête : une alerte perdue ne casse jamais l'opération métier. */
    }
  })();
}

/**
 * Message d'essai déclenché depuis l'écran d'administration.
 *
 * Contrairement à envoyerTelegram, il court-circuite l'interrupteur général et
 * les cases par événement (on teste un jeton, pas un réglage), et il RENVOIE
 * l'erreur de Telegram telle quelle : « chat not found », « Unauthorized »…
 * c'est la seule information qui permette à l'admin de se dépanner seul.
 */
export async function testerTelegram(
  jeton: string,
  chatId: string,
  marque = "OpenBanking"
): Promise<ResultatTelegram> {
  const j = jeton.trim();
  const c = chatId.trim();
  if (!j) return { ok: false, description: "Aucun jeton de bot n'est enregistré." };
  if (!c) return { ok: false, description: "Aucun identifiant de conversation n'est enregistré." };

  const texte = [
    "✅ <b>Message d'essai</b>",
    "",
    `La configuration Telegram de ${echapper(marque)} fonctionne : les alertes arriveront dans cette conversation.`,
    "",
    `<i>${echapper(marque)} · ${new Date().toLocaleString("fr-FR")}</i>`,
  ].join("\n");

  return appelerSendMessage(j, c, texte);
}

/**
 * Nom lisible d'un client pour le corps d'un message. Ne lève jamais : un nom
 * manquant ne doit pas empêcher l'alerte de partir.
 */
export async function nomClient(userId: string): Promise<string> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    });
    if (!user) return "client inconnu";
    return `${user.firstName} ${user.lastName}`.trim() || "client inconnu";
  } catch {
    return "client inconnu";
  }
}

/** Nom lisible d'un administrateur. Ne lève jamais. */
export async function nomAdmin(adminId: string): Promise<string> {
  try {
    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: { name: true, email: true },
    });
    if (!admin) return "administrateur inconnu";
    return admin.name || admin.email;
  } catch {
    return "administrateur inconnu";
  }
}

/**
 * Nom du titulaire d'un compte, à partir de l'identifiant du compte.
 * Renvoie aussi le numéro de compte, souvent utile dans le même message.
 */
export async function titulaireDuCompte(
  accountId: string | null | undefined
): Promise<{ nom: string; numero: string | null }> {
  if (!accountId) return { nom: "client inconnu", numero: null };
  try {
    const compte = await prisma.account.findUnique({
      where: { id: accountId },
      select: { accountNumber: true, user: { select: { firstName: true, lastName: true } } },
    });
    if (!compte) return { nom: "client inconnu", numero: null };
    return {
      nom: `${compte.user.firstName} ${compte.user.lastName}`.trim() || "client inconnu",
      numero: compte.accountNumber,
    };
  } catch {
    return { nom: "client inconnu", numero: null };
  }
}

/**
 * Réduit un IBAN à ses quatre derniers caractères : « •••• 4321 ».
 * Un IBAN complet est une coordonnée bancaire — il ne sort pas de la banque.
 */
export function ibanMasque(iban: string | null | undefined): string | null {
  if (!iban) return null;
  const brut = iban.replace(/\s+/g, "");
  if (brut.length <= 4) return "••••";
  return `•••• ${brut.slice(-4)}`;
}

/**
 * Réduit un numéro de compte à ses quatre derniers caractères.
 *
 * Masquer l'IBAN mais publier le numéro de compte entier serait incohérent :
 * `EK2437933322` est précisément la coordonnée qu'un tiers doit fournir pour
 * viser ce compte en virement interne. Ces messages partent chez Telegram, hors
 * de l'infrastructure de la banque — la règle « aucune coordonnée complète »
 * vaut donc pour les deux. L'exploitant retrouve le dossier par le nom du
 * client, qui figure dans le même message.
 */
export function compteMasque(numero: string | null | undefined): string | null {
  if (!numero) return null;
  const brut = numero.replace(/\s+/g, "");
  if (brut.length <= 4) return "••••";
  return `•••• ${brut.slice(-4)}`;
}

/** Montant lisible dans un message (jamais un flottant brut). */
export function montantLisible(montant: unknown, devise: string): string {
  const n = Number(montant);
  if (!Number.isFinite(n)) return `${String(montant)} ${devise}`;
  return `${n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${devise}`;
}
