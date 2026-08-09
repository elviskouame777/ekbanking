import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram, nomClient } from "../lib/telegram.js";
import { notifierParEmail, baseUrlPublique } from "../lib/mailer.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * MESSAGERIE SÉCURISÉE — le titulaire écrit à son conseiller, la banque répond.
 *
 * UN FIL PAR TITULAIRE, et c'est ce qui rend la confidentialité DÉMONTRABLE
 * plutôt que seulement vérifiée.
 *
 * Les routes clientes de ce fichier n'acceptent AUCUN identifiant : ni de
 * conversation, ni de message, ni d'utilisateur. Le fil se déduit du porteur du
 * jeton (`Conversation.userId` est @unique). Il n'y a donc pas une surface
 * d'IDOR protégée par un `where` qu'un remaniement pourrait un jour oublier —
 * il n'y a pas de surface du tout. Un client ne peut pas demander le fil d'un
 * autre : la question n'est pas exprimable dans l'API.
 *
 * Les deux seuls paramètres acceptés côté client, `apres` et `avant`, sont des
 * ENTIERS de position DANS le fil déjà résolu. Un entier hors des bornes ne
 * donne rien de plus qu'un tableau vide.
 *
 * ⚠️ INJECTION — LA RÈGLE QUI GOUVERNE CE FICHIER.
 * `Message.body` est écrit par un CLIENT et relu par un ADMINISTRATEUR. Il est
 * stocké et servi en TEXTE BRUT : aucune route ne le met en HTML, ne le
 * transforme en lien, ne l'insère dans un gabarit. Les deux frontends doivent
 * le poser par `textContent`. Un client qui écrit « <script>alert(1)</script> »
 * doit voir s'afficher ces dix-neuf caractères, chez lui comme chez le
 * conseiller. Il en va de même pour `apercu` dans la corbeille du back-office,
 * qui est le début d'un `body`.
 *
 * ⚠️ CE FICHIER NE TOUCHE NI AU GRAND LIVRE NI À UN MONTANT. Il n'importe
 * ni lib/ledger.ts ni rien qui écrive sur un compte.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * TEMPS RÉEL — CE QUI A ÉTÉ CHOISI, ET POURQUOI
 *
 * Contrainte : server.ts pose, par un hook onRoute, un quota de 300 requêtes
 * par minute et PAR IP sur tout /api/ (20/min sur /api/auth/). Ce hook ÉCRASE
 * la configuration de chaque route : une route de messagerie ne peut pas se
 * donner un plafond à elle. Le quota est par IP, pas par utilisateur — un
 * bureau derrière un même NAT, ou un conseiller travaillant depuis le même
 * réseau qu'un client, partagent les 300.
 *
 * ── Ce qui a été ÉCARTÉ ───────────────────────────────────────────────────
 *
 * · SONDAGE À 2 s. 30 req/min et par onglet. Dix onglets ouverts (un foyer, un
 *   bureau, ou simplement un client qui ne ferme jamais rien) = 300/min : le
 *   quota est épuisé par la seule messagerie, et le reste de l'espace client
 *   part en 429. Le client ne verrait plus son solde parce qu'il a laissé sa
 *   messagerie ouverte. Ce scénario n'est pas théorique : il s'est produit
 *   dans ce dépôt sur /api/auth/ (routes/qrLogin.ts, 26 relevés → 19 réponses,
 *   7 refus).
 *
 * · SSE (EventSource). Écarté pour une raison d'AUTHENTIFICATION, pas de
 *   capacité : `EventSource` ne sait pas porter d'en-tête `Authorization`. Il
 *   faudrait mettre le JWT dans l'URL — or ce dépôt a déjà payé ce prix une
 *   fois (server.ts, sérialiseur `reqSansQuery` : un jeton en paramètre s'était
 *   retrouvé EN CLAIR dans les journaux). Un flux authentifié par query
 *   rouvrirait cette plaie, et l'étendrait aux journaux du proxy, au `Referer`
 *   et à l'historique du navigateur. La variante `fetch()` + `ReadableStream`
 *   porte bien l'en-tête, mais perd la reconnexion automatique qui est la seule
 *   raison de choisir SSE.
 *
 * · WEBSOCKET / LONG-POLL. Aucune infrastructure de connexion persistante sur
 *   ce déploiement, et une seule instance (render.yaml, numInstances: 1). Le
 *   long-poll (requête tenue ~25 s) reste le repli honnête SI une latence
 *   inférieure à 2 s devenait exigée : 2,4 req/min et par onglet, au prix de N
 *   connexions retenues — à mesurer avant, pas à supposer.
 *
 * ── Ce qui a été RETENU : sondage adaptatif, borné par le curseur `seq` ────
 *
 * Le patron existe déjà dans ce dépôt et il a été éprouvé (client-app/
 * login.html, connexion par QR) : intervalle fixe, sondage SUSPENDU quand
 * `document.hidden`, rattrapage immédiat au `visibilitychange`, et un 429 traité
 * comme « rien de neuf », jamais comme une erreur.
 *
 *   poste                                       cadence     req/min
 *   ─────────────────────────────────────────────────────────────────
 *   pastille non-lus, toutes les pages          greffée sur       0
 *                                               /notifications/count
 *                                               déjà appelé 1×/rendu
 *   fil ouvert, onglet VISIBLE                  10 s              6
 *   onglet en ARRIÈRE-PLAN                      arrêté            0
 *   fil ouvert mais inactif > 5 min             30 s              2
 *   envoi d'un message                          —          2 ponctuels
 *   corbeille du back-office (admin)            30 s              2
 *
 * Soit 6 req/min pour un client réellement en train d'échanger : 2 % du budget.
 * Trois onglets : 18/min, 6 %. Dix onglets : 60/min, 20 % — il reste 240 req/min
 * pour tout le reste de l'espace client, là où un sondage à 2 s en laissait
 * ZÉRO. Un onglet oublié en arrière-plan coûte exactement 0.
 *
 * ── Ce que le SERVEUR fait pour tenir ce budget ───────────────────────────
 *
 *  1. LE SONDAGE N'ÉCRIT RIEN. `GET …/messages?apres=<seq>` est en lecture
 *     seule. Marquer « lu » est un POST distinct, déclenché par le geste de
 *     l'utilisateur — sinon un onglet ouvert dans un coin marquerait comme lus
 *     des messages que personne n'a regardés, et écrirait 6 fois par minute.
 *  2. LE SONDAGE EST BON MARCHÉ. Avec `apres`, la requête tape l'index unique
 *     (conversationId, seq) et ne rend que ce qui a changé — le plus souvent
 *     rien. La pastille lit un ENTIER dénormalisé sur la ligne de conversation,
 *     jamais un COUNT sur la table des messages.
 *  3. `Cache-Control: no-store` sur tout ce qui est sondé : sans cela, un
 *     mandataire pourrait servir un fil périmé — ou pire, celui d'un autre.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/* ─────────────────────────────────────────────────────────────
   RÉGLAGES
   ───────────────────────────────────────────────────────────── */

/** Longueur maximale d'un message. Servie aux frontends (`maxCaracteres`). */
const MAX_CARACTERES = 4000;

/** Messages rendus au premier chargement d'un fil (les plus récents). */
const PAGE_INITIALE = 200;

/** Messages rendus par « charger les plus anciens » (`?avant=`). */
const PAGE_ANTERIEURE = 50;

/** Messages rendus par un relevé incrémental (`?apres=`). Large : un client
 *  qui revient après une nuit doit tout récupérer en un seul appel. */
const PAGE_INCREMENT = 200;

/** Longueur de l'aperçu conservé sur la conversation pour la corbeille admin. */
const LONGUEUR_APERCU = 160;

/** Conversations listées dans la corbeille du back-office. */
const MAX_CORBEILLE = 200;

/** Anti-inondation CÔTÉ CLIENT : au-delà, 429 avec un message en français.
 *  Le quota par IP de server.ts ne suffit pas ici — il protège le serveur, pas
 *  le conseiller, et il compte aussi les consultations de solde du client. */
const FLOOD_FENETRE_MS = 5 * 60_000;
const FLOOD_MAX_MESSAGES = 20;

/* ─── COURRIEL « votre conseiller vous a écrit » : REGROUPEMENT ────────────
   Un conseiller qui écrit cinq messages d'affilée ne doit pas produire cinq
   courriels. Deux bornes, et elles ne disent pas la même chose :

   · PLANCHER (15 min) — délai minimal ENTRE DEUX COURRIELS, quoi qu'il arrive.
     C'est lui qui tient une conversation en direct : le client lit, répond,
     le conseiller relance ; sans plancher, chaque aller-retour ferait un
     courriel alors que le client est déjà devant son écran.

   · RELANCE (24 h) — au bout de ce délai, un nouveau message vaut un nouveau
     courriel MÊME SI le précédent n'a jamais été relevé. Sans cette borne, un
     client qui laisse traîner une réponse ne serait plus jamais prévenu de
     rien : la règle « on n'écrit que sur le premier non-lu » se retournerait
     contre lui, et une demande de pièce urgente dormirait en silence.

   La règle nominale reste « un courriel par SALVE » : on écrit quand le
   compteur de non-lus du client vient de passer de 0 à 1, c'est-à-dire quand
   il avait tout relevé. Les messages suivants s'ajoutent au fil sans rien
   réémettre — le courriel déjà parti les annonce tous. */
const EMAIL_CONSEILLER_PLANCHER_MS = 15 * 60_000;
const EMAIL_CONSEILLER_RELANCE_MS = 24 * 60 * 60_000;

const EXPEDITEUR_CLIENT = "CLIENT";
const EXPEDITEUR_ADMIN = "ADMIN";
const STATUT_OUVERTE = "OPEN";
const STATUT_CLASSEE = "CLOSED";

/* ─────────────────────────────────────────────────────────────
   NORMALISATION DU CORPS

   Le corps arrive d'un champ de saisie : il peut contenir des retours chariot
   Windows, des espaces en fin de ligne, et des caractères de contrôle qu'aucun
   clavier ne produit mais qu'un appel direct à l'API peut poser.

   ⚠️ L'OCTET NUL N'EST PAS UNE QUESTION D'HYGIÈNE : une colonne `text` de
   Postgres le REFUSE (« invalid byte sequence for encoding UTF8: 0x00 »). Sans
   ce filtre, un corps contenant un octet nul ferait remonter une erreur Prisma
   brute en 500 au lieu d'un refus propre.
   ───────────────────────────────────────────────────────────── */
function normaliserCorps(brut: string): string {
  return (
    brut
      // Retours chariot Windows et Mac classique → saut de ligne simple.
      .replace(/\r\n?/g, "\n")
      // Caractères de contrôle C0/C1, SAUF le saut de ligne et la tabulation.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      /* FORMATAGE BIDIRECTIONNEL et caractères de LARGEUR NULLE.
         ⚠️ CE N'EST PAS DE L'HYGIÈNE, C'EST UNE QUESTION DE PREUVE. Ces points
         de code ne dessinent rien : ils réordonnent ce que l'œil lit. Un client
         écrivant « le virement de <U+202E>01<U+202C> euros » fait afficher
         « 10 » au conseiller alors que « 01 » est stocké — mesuré sur ce
         serveur, capture d'écran à l'appui. Dans une conversation bancaire où
         circulent des montants et des références, l'écran et l'enregistrement
         doivent dire la MÊME chose : c'est ce qui sera relu, exporté, produit
         en cas de litige. Les caractères de largeur nulle, eux, découpent un
         mot sans se voir (« vire<U+200B>ment ») et faussent toute recherche.
         Filtré ICI parce que ce point passe dans les DEUX sens — envoi du
         client et réponse de l'administration — et qu'il assainit du même coup
         l'aperçu de la corbeille. Le corriger en CSS ne marcherait pas :
         `unicode-bidi: isolate` isole une bulle de ses voisines, il n'annule
         pas un U+202E posé À L'INTÉRIEUR du texte. */
      // eslint-disable-next-line no-misleading-character-class
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
      /* Empilement de DIACRITIQUES COMBINANTS. Ils se posent tous sur un même
         caractère de base : la ligne garde sa hauteur pour la mise en page,
         mais l'encre s'étire en colonne verticale par-dessus le reste de la
         conversation (mesuré : 1200 marques dans une bulle de 87 px, peinture
         courant sur tout le panneau de lecture du conseiller). Quatre marques
         d'affilée couvrent tout alphabet réel ; au-delà, c'est du barbouillage.
         Le filet CSS (shared/messagerie.css) borne l'affichage ; celui-ci évite
         en plus de STOCKER 4000 caractères qui ne portent aucun sens. */
      .replace(/([\u0300-\u036F]{4})[\u0300-\u036F]+/g, "$1")
      // Plus de deux lignes vides d'affilée n'apporte rien et casse la mise en page.
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** Début du message, conservé sur la conversation pour la corbeille admin.
 *  ⚠️ TEXTE ÉCRIT PAR UN UTILISATEUR : `textContent` côté back-office. */
function apercuDe(corps: string): string {
  const plat = corps.replace(/\s+/g, " ").trim();
  return plat.length <= LONGUEUR_APERCU ? plat : `${plat.slice(0, LONGUEUR_APERCU - 1)}…`;
}

/* ─────────────────────────────────────────────────────────────
   PROJECTIONS

   Une seule forme de message, servie à l'identique aux deux frontends : ce qui
   s'affiche chez le client est ce qui s'affiche chez le conseiller, au nom de
   l'auteur près. Rien d'interne ne sort — ni `conversationId`, ni
   `senderAdminId` : le premier n'a aucun usage pour une interface qui n'a
   qu'un fil, le second désignerait nominativement un employé dans une réponse
   servie à un client.
   ───────────────────────────────────────────────────────────── */

type LigneMessage = {
  id: string;
  seq: number;
  senderType: string;
  senderName: string | null;
  body: string;
  createdAt: Date;
  readAt: Date | null;
};

const SELECT_MESSAGE = {
  id: true,
  seq: true,
  senderType: true,
  senderName: true,
  body: true,
  createdAt: true,
  readAt: true,
} as const;

function vueMessage(m: LigneMessage) {
  return {
    id: m.id,
    /** Position dans le fil (1, 2, 3…). C'est le curseur du sondage. */
    seq: m.seq,
    /** « CLIENT » (le titulaire) ou « BANQUE ». Jamais « ADMIN » : le client
     *  parle à sa banque, pas à un panneau d'administration. */
    auteur: m.senderType === EXPEDITEUR_ADMIN ? ("BANQUE" as const) : ("CLIENT" as const),
    /** Nom du conseiller, figé à l'envoi. null pour un message du client. */
    auteurNom: m.senderName,
    /** ⚠️ TEXTE BRUT. `textContent`, jamais `innerHTML`. */
    corps: m.body,
    envoyeAt: m.createdAt,
    /** Instant où le DESTINATAIRE l'a relevé. null = pas encore lu. */
    luAt: m.readAt,
  };
}

type LigneConversation = {
  status: string;
  lastSeq: number;
  lastMessageAt: Date;
  unreadForClient: number;
  unreadForAdmin: number;
  clientLastReadAt: Date | null;
  adminLastReadAt: Date | null;
};

/** Ce que le TITULAIRE voit de l'état de son fil. */
function vueConversationClient(c: LigneConversation | null) {
  if (!c) {
    return {
      existe: false,
      statut: STATUT_OUVERTE,
      dernierSeq: 0,
      dernierMessageAt: null as Date | null,
      nonLus: 0,
      luParLaBanqueAt: null as Date | null,
    };
  }
  return {
    existe: true,
    statut: c.status,
    /** Dernier numéro d'ordre du fil : c'est le curseur à renvoyer en `?apres=`. */
    dernierSeq: c.lastSeq,
    dernierMessageAt: c.lastMessageAt,
    /** Messages de la banque que le titulaire n'a pas encore relevés. */
    nonLus: c.unreadForClient,
    /** Dernière relève de la banque (« votre conseiller a lu jusqu'ici »). */
    luParLaBanqueAt: c.adminLastReadAt,
  };
}

/** Ce que le CONSEILLER voit de l'état du fil d'un client. */
function vueConversationAdmin(c: (LigneConversation & { id: string }) | null) {
  if (!c) {
    return {
      existe: false,
      id: null as string | null,
      statut: STATUT_OUVERTE,
      dernierSeq: 0,
      dernierMessageAt: null as Date | null,
      nonLus: 0,
      luParLeClientAt: null as Date | null,
    };
  }
  return {
    existe: true,
    id: c.id,
    statut: c.status,
    dernierSeq: c.lastSeq,
    dernierMessageAt: c.lastMessageAt,
    /** Messages du client que la banque n'a pas encore relevés. */
    nonLus: c.unreadForAdmin,
    luParLeClientAt: c.clientLastReadAt,
  };
}

/* ─────────────────────────────────────────────────────────────
   VALIDATION
   ───────────────────────────────────────────────────────────── */

const envoiSchema = z.object({
  corps: z.string().min(1).max(MAX_CARACTERES * 2),
});

/** Curseurs de lecture. Deux entiers positifs, mutuellement exclusifs. */
const curseurSchema = z
  .object({
    apres: z.coerce.number().int().min(0).max(2_000_000_000).optional(),
    avant: z.coerce.number().int().min(1).max(2_000_000_000).optional(),
  })
  .refine((v) => !(v.apres !== undefined && v.avant !== undefined), {
    message: "Fournissez « apres » OU « avant », pas les deux.",
  });

/**
 * Pourquoi ce curseur est refusé — la VRAIE raison, pas la plus fréquente.
 *
 * `curseurSchema` porte plusieurs règles : type entier, bornes, et seulement en
 * DERNIER la clause `.refine()` d'exclusion mutuelle. Renvoyer le message de
 * l'exclusion quel que soit l'échec désignait un problème inexistant : sur sept
 * refus mesurés, cinq ne portaient qu'un seul paramètre — « pas les deux » n'y
 * voulait rien dire. Le refus lui-même était correct (400, rien de divulgué) ;
 * c'est le diagnostic qui envoyait l'intégrateur chercher au mauvais endroit.
 *
 * Une seule fonction pour les DEUX routes : c'est ce qui empêche les deux
 * messages de redivereger au prochain remaniement.
 */
function refusCurseur(erreur: z.ZodError): string {
  // `custom` est le code de la clause .refine() — donc de l'exclusion mutuelle.
  return erreur.issues.some((probleme) => probleme.code === "custom")
    ? "Fournissez « apres » OU « avant », pas les deux."
    : "Les paramètres « apres » et « avant » doivent être des entiers positifs.";
}

const idSchema = z.string().uuid();

/* ─────────────────────────────────────────────────────────────
   ÉCRITURE

   Un message et l'état du fil changent ENSEMBLE ou pas du tout : le numéro
   d'ordre, la date du dernier message, l'aperçu et le compteur de non-lus sont
   écrits dans une seule transaction.
   ───────────────────────────────────────────────────────────── */

/**
 * Le frein anti-inondation s'est déclenché.
 *
 * Levée DANS la transaction d'écriture, elle l'annule : c'est ce qui rend le
 * plafond exact au lieu d'indicatif. Une classe dédiée plutôt qu'un booléen de
 * retour, parce qu'annuler une transaction Prisma demande de lever.
 */
class TropDeMessages extends Error {
  constructor() {
    super("Plafond d'envoi atteint");
    this.name = "TropDeMessages";
  }
}

/**
 * Renvoie l'identifiant du fil du titulaire, en le créant si besoin.
 *
 * La contrainte @unique(userId) arbitre la course : si deux requêtes du même
 * client créent le fil en même temps, l'une échoue sur la contrainte et relit
 * ce que l'autre vient d'écrire. Jamais deux fils pour un même titulaire.
 */
async function assurerFil(userId: string): Promise<string> {
  const existant = await prisma.conversation.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (existant) return existant.id;

  try {
    const cree = await prisma.conversation.create({ data: { userId }, select: { id: true } });
    return cree.id;
  } catch {
    const relu = await prisma.conversation.findUniqueOrThrow({
      where: { userId },
      select: { id: true },
    });
    return relu.id;
  }
}

/**
 * Ajoute un message au fil et met l'état à jour, en une transaction.
 *
 * ⚠️ L'ORDRE EST VOULU : la conversation est mise à jour EN PREMIER, et c'est
 * son UPDATE qui attribue le numéro d'ordre. `UPDATE … SET "lastSeq" =
 * "lastSeq" + 1` prend un verrou sur la ligne : deux envois simultanés se
 * sérialisent dessus, le second relit la valeur commise par le premier et
 * obtient le rang suivant. Attribuer le rang par un `count()` préalable, ou par
 * une lecture puis une écriture, aurait donné deux fois le même numéro — et la
 * contrainte @@unique(conversationId, seq) aurait alors fait échouer un envoi
 * légitime.
 */
async function ajouterMessage(params: {
  conversationId: string;
  expediteur: typeof EXPEDITEUR_CLIENT | typeof EXPEDITEUR_ADMIN;
  corps: string;
  adminId?: string;
  adminNom?: string;
  /** Un message de la banque ROUVRE un fil classé (voir schema.prisma). */
  rouvrir?: boolean;
  /** Frein anti-inondation, compté SOUS LE VERROU (voir TropDeMessages). */
  plafond?: { fenetreMs: number; max: number };
}) {
  const maintenant = new Date();
  const versLaBanque = params.expediteur === EXPEDITEUR_CLIENT;

  return prisma.$transaction(async (tx) => {
    const fil = await tx.conversation.update({
      where: { id: params.conversationId },
      data: {
        lastSeq: { increment: 1 },
        lastMessageAt: maintenant,
        lastSenderType: params.expediteur,
        lastPreview: apercuDe(params.corps),
        ...(versLaBanque
          ? { unreadForAdmin: { increment: 1 } }
          : { unreadForClient: { increment: 1 } }),
        // Un message rouvre toujours le fil : classé ou non, il attend une suite.
        ...(params.rouvrir ? { status: STATUT_OUVERTE } : {}),
      },
      select: {
        id: true,
        status: true,
        lastSeq: true,
        lastMessageAt: true,
        unreadForClient: true,
        unreadForAdmin: true,
        clientLastReadAt: true,
        adminLastReadAt: true,
        /* Lu ICI, dans la transaction qui écrit déjà la ligne, pour que la
           décision d'envoyer un courriel au titulaire ne coûte pas une requête
           de plus sur le chemin de la réponse du conseiller. Ne sort dans
           AUCUNE projection : vueConversationClient et vueConversationAdmin
           composent toutes deux un objet explicite, champ par champ. */
        lastClientEmailAt: true,
      },
    });

    /* ── FREIN ANTI-INONDATION, COMPTÉ ICI ET NULLE PART AILLEURS ──────────
       Le comptage DOIT être dans cette transaction, et APRÈS l'UPDATE
       ci-dessus. Compté avant (lecture puis écriture, hors transaction), il ne
       bornait rien : en READ COMMITTED, N envois simultanés lisaient tous le
       même « 0 » et passaient tous — 59 messages acceptés sur une rafale de 60
       pour un plafond annoncé de 20, mesuré sur ce serveur.

       Ici, l'UPDATE a déjà pris le VERROU DE LIGNE de la conversation (c'est
       lui qui attribue `seq`, voir plus haut) : les envois concurrents du même
       fil s'empilent dessus et se sérialisent. Chacun compte donc APRÈS la
       validation du précédent, et lit un compteur exact.

       Lever ANNULE la transaction : ni message, ni incrément de `lastSeq`, ni
       compteur de non-lus — un envoi refusé ne laisse aucune trace. */
    if (params.plafond) {
      const recents = await tx.message.count({
        where: {
          conversationId: fil.id,
          senderType: params.expediteur,
          createdAt: { gt: new Date(maintenant.getTime() - params.plafond.fenetreMs) },
        },
      });
      if (recents >= params.plafond.max) throw new TropDeMessages();
    }

    const message = await tx.message.create({
      data: {
        conversationId: fil.id,
        seq: fil.lastSeq,
        senderType: params.expediteur,
        senderAdminId: params.adminId ?? null,
        senderName: params.adminNom ?? null,
        body: params.corps,
        createdAt: maintenant,
      },
      select: SELECT_MESSAGE,
    });

    return { fil, message };
  });
}

/* ═════════════════════════════════════════════════════════════
   ROUTES CLIENT

   AUCUNE n'accepte d'identifiant. Le fil est celui de request.auth.sub.
   ═════════════════════════════════════════════════════════════ */

async function clientMessageRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /**
   * Le fil du titulaire.
   *
   * Trois usages, une seule route :
   *   · sans paramètre      → les 200 derniers messages (ouverture de la page) ;
   *   · ?apres=<seq>        → ce qui a été écrit depuis (le SONDAGE, 10 s) ;
   *   · ?avant=<seq>        → les 50 messages précédents (« plus anciens »).
   *
   * EN LECTURE SEULE, toujours : rien n'est marqué « lu » ici. Un onglet laissé
   * ouvert ne doit pas déclarer lus des messages que personne n'a regardés.
   */
  app.get("/api/client/messages", async (request, reply) => {
    const parsed = curseurSchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: refusCurseur(parsed.error) });
    }
    const { apres, avant } = parsed.data;

    reply.header("Cache-Control", "no-store");

    const fil = await prisma.conversation.findUnique({
      where: { userId: request.auth!.sub },
      select: {
        id: true,
        status: true,
        lastSeq: true,
        lastMessageAt: true,
        unreadForClient: true,
        unreadForAdmin: true,
        clientLastReadAt: true,
        adminLastReadAt: true,
      },
    });

    // Aucun fil : le titulaire n'a jamais écrit et la banque non plus. On ne
    // CRÉE RIEN — une consultation n'écrit pas en base (même règle que
    // lib/telegram.ts, qui ne crée jamais la ligne singleton pour se taire).
    if (!fil) {
      return {
        conversation: vueConversationClient(null),
        messages: [],
        incrementiel: apres !== undefined,
        plusAnciens: false,
        maxCaracteres: MAX_CARACTERES,
      };
    }

    let messages: LigneMessage[];
    let plusAnciens = false;

    if (apres !== undefined) {
      messages = await prisma.message.findMany({
        where: { conversationId: fil.id, seq: { gt: apres } },
        orderBy: { seq: "asc" },
        take: PAGE_INCREMENT,
        select: SELECT_MESSAGE,
      });
    } else if (avant !== undefined) {
      const page = await prisma.message.findMany({
        where: { conversationId: fil.id, seq: { lt: avant } },
        orderBy: { seq: "desc" },
        take: PAGE_ANTERIEURE,
        select: SELECT_MESSAGE,
      });
      messages = page.reverse();
      plusAnciens = (messages[0]?.seq ?? 1) > 1;
    } else {
      const page = await prisma.message.findMany({
        where: { conversationId: fil.id },
        orderBy: { seq: "desc" },
        take: PAGE_INITIALE,
        select: SELECT_MESSAGE,
      });
      messages = page.reverse();
      plusAnciens = (messages[0]?.seq ?? 1) > 1;
    }

    return {
      conversation: vueConversationClient(fil),
      messages: messages.map(vueMessage),
      /** true quand la réponse ne contient QUE la suite (relevé de sondage). */
      incrementiel: apres !== undefined,
      /** true s'il reste des messages avant le premier rendu (`?avant=`). */
      plusAnciens,
      maxCaracteres: MAX_CARACTERES,
    };
  });

  /**
   * Le titulaire écrit à son conseiller.
   *
   * Crée le fil au premier message. Rouvre un fil classé : voir schema.prisma,
   * « classé » est un rangement pour la banque, jamais une porte fermée au
   * client.
   */
  app.post("/api/client/messages", async (request, reply) => {
    const parsed = envoiSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Le message est vide ou trop long." });
    }

    const corps = normaliserCorps(parsed.data.corps);
    if (!corps) {
      return reply.code(400).send({ error: "Votre message est vide." });
    }
    if (corps.length > MAX_CARACTERES) {
      return reply.code(400).send({
        error: `Votre message dépasse ${MAX_CARACTERES} caractères. Découpez-le en plusieurs envois.`,
      });
    }

    const userId = request.auth!.sub;
    const conversationId = await assurerFil(userId);

    /* Anti-inondation. Le quota par IP de server.ts protège le SERVEUR ; celui-ci
       protège le CONSEILLER, et il ne pénalise que l'écriture — un client freiné
       ici continue de consulter ses comptes normalement.

       ⚠️ LE COMPTAGE EST DANS ajouterMessage(), sous le verrou de ligne de la
       conversation. Ne PAS le remonter ici : compter avant d'écrire, hors
       transaction, laissait passer une rafale entière (mesuré : 59 acceptés
       sur 60 envois simultanés pour un plafond de 20). */
    let resultat;
    try {
      resultat = await ajouterMessage({
        conversationId,
        expediteur: EXPEDITEUR_CLIENT,
        corps,
        rouvrir: true,
        plafond: { fenetreMs: FLOOD_FENETRE_MS, max: FLOOD_MAX_MESSAGES },
      });
    } catch (erreur) {
      if (erreur instanceof TropDeMessages) {
        return reply.code(429).send({
          error:
            `Vous avez envoyé ${FLOOD_MAX_MESSAGES} messages en quelques minutes. ` +
            `Patientez un instant : votre conseiller a bien reçu les précédents.`,
        });
      }
      throw erreur;
    }
    const { fil, message } = resultat;

    /* Alerte à l'exploitant, SANS le texte du message : ces alertes sortent de
       l'infrastructure de la banque (lib/telegram.ts, en-tête « CONFIDENTIALITÉ »).
       Fire-and-forget : la réponse du client ne l'attend pas. */
    notifierTelegram("message_client", "Message d'un client", async () => [
      { label: "Client", valeur: await nomClient(userId) },
      { label: "Longueur", valeur: `${corps.length} caractères` },
      "Le contenu se lit dans le back-office, il n'est pas repris ici.",
    ]);

    reply.header("Cache-Control", "no-store");
    return reply.code(201).send({
      message: vueMessage(message),
      conversation: vueConversationClient(fil),
    });
  });

  /**
   * Le titulaire relève sa messagerie : tous les messages de la banque passent
   * à « lu » et la pastille retombe à zéro.
   *
   * Écriture DÉCLENCHÉE PAR UN GESTE, jamais par le sondage — c'est ce qui
   * garde la route de sondage en lecture seule.
   *
   * `unreadForClient` est remis à 0 de façon AUTORITAIRE (et non décrémenté) :
   * c'est ce qui fait qu'une dérive éventuelle du compteur dénormalisé ne
   * survit jamais à une lecture.
   */
  app.post("/api/client/messages/read", async (request, reply) => {
    const maintenant = new Date();
    const fil = await prisma.conversation.findUnique({
      where: { userId: request.auth!.sub },
      select: { id: true },
    });
    if (!fil) return reply.send({ ok: true, marques: 0, nonLus: 0 });

    const [marquage] = await prisma.$transaction([
      prisma.message.updateMany({
        where: { conversationId: fil.id, senderType: EXPEDITEUR_ADMIN, readAt: null },
        data: { readAt: maintenant },
      }),
      prisma.conversation.update({
        where: { id: fil.id },
        data: { unreadForClient: 0, clientLastReadAt: maintenant },
      }),
    ]);

    reply.header("Cache-Control", "no-store");
    return reply.send({ ok: true, marques: marquage.count, nonLus: 0 });
  });
}

/* ═════════════════════════════════════════════════════════════
   ROUTES ADMIN

   Le back-office désigne un fil par l'identifiant du CLIENT (et non par celui
   de la conversation) : c'est l'axe de navigation naturel du panneau — on ouvre
   une fiche client, on y lit sa messagerie —, et cela évite de faire circuler
   un second identifiant qui ne désigne rien d'autre.
   ═════════════════════════════════════════════════════════════ */

async function adminMessageRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /**
   * LA CORBEILLE : tous les fils, du plus récemment actif au plus ancien.
   *
   * UNE seule requête, grâce aux colonnes dénormalisées de Conversation
   * (dernier message, aperçu, compteur). Sans elles il faudrait une requête par
   * fil, sur un écran que le back-office rafraîchit toutes les 30 s.
   */
  app.get("/api/admin/messages", async (request, reply) => {
    const { filtre } = (request.query ?? {}) as { filtre?: string };

    const where =
      filtre === "nonlus"
        ? { unreadForAdmin: { gt: 0 } }
        : filtre === "classees"
          ? { status: STATUT_CLASSEE }
          : filtre === "toutes"
            ? {}
            : { status: STATUT_OUVERTE };

    const fils = await prisma.conversation.findMany({
      where,
      orderBy: { lastMessageAt: "desc" },
      take: MAX_CORBEILLE,
      select: {
        id: true,
        userId: true,
        status: true,
        lastMessageAt: true,
        lastSeq: true,
        lastSenderType: true,
        lastPreview: true,
        unreadForAdmin: true,
        adminLastReadAt: true,
        user: {
          select: { firstName: true, lastName: true, customerNumber: true, status: true },
        },
      },
    });

    // Totaux : ils portent sur TOUTE la table, pas sur la page filtrée — la
    // pastille doit dire « 7 messages en attente », même si l'écran affiche
    // les fils classés.
    const [somme, nbFils] = await Promise.all([
      prisma.conversation.aggregate({ _sum: { unreadForAdmin: true } }),
      prisma.conversation.count({ where: { unreadForAdmin: { gt: 0 } } }),
    ]);

    reply.header("Cache-Control", "no-store");
    return {
      conversations: fils.map((f) => ({
        userId: f.userId,
        client: `${f.user.firstName} ${f.user.lastName}`.trim(),
        customerNumber: f.user.customerNumber,
        /** État du COMPTE du client (ACTIVE, PENDING, SUSPENDED…), pas du fil. */
        statutClient: f.user.status,
        statut: f.status,
        nonLus: f.unreadForAdmin,
        dernierMessageAt: f.lastMessageAt,
        dernierSeq: f.lastSeq,
        /** « CLIENT » ou « BANQUE » : qui a parlé en dernier. */
        dernierAuteur:
          f.lastSenderType === EXPEDITEUR_ADMIN
            ? ("BANQUE" as const)
            : f.lastSenderType === EXPEDITEUR_CLIENT
              ? ("CLIENT" as const)
              : null,
        /** ⚠️ DÉBUT D'UN MESSAGE ÉCRIT PAR UN CLIENT. `textContent`, jamais `innerHTML`. */
        apercu: f.lastPreview,
        releveAt: f.adminLastReadAt,
      })),
      totalNonLus: somme._sum.unreadForAdmin ?? 0,
      conversationsNonLues: nbFils,
    };
  });

  /** Pastille du back-office. Deux agrégats indexés, aucune donnée transportée. */
  app.get("/api/admin/messages/count", async (_request, reply) => {
    const [somme, nbFils] = await Promise.all([
      prisma.conversation.aggregate({ _sum: { unreadForAdmin: true } }),
      prisma.conversation.count({ where: { unreadForAdmin: { gt: 0 } } }),
    ]);
    reply.header("Cache-Control", "no-store");
    return { nonLus: somme._sum.unreadForAdmin ?? 0, conversations: nbFils };
  });

  /**
   * Le fil d'UN client, vu du back-office. Mêmes curseurs que côté client.
   *
   * NON JOURNALISÉ, contrairement à l'ouverture d'une pièce d'identité
   * (routes/clientDocuments.ts). Ce n'est pas un oubli : cet écran est SONDÉ
   * toutes les 30 s, et une trace par relevé noierait AuditLog sous des milliers
   * de lignes qui ne disent rien — au point de rendre illisibles les traces qui,
   * elles, comptent. Ce qui est journalisé ici, ce sont les ACTES : répondre,
   * classer, rouvrir.
   */
  app.get("/api/admin/users/:id/messages", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }
    const parsed = curseurSchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: refusCurseur(parsed.error) });
    }
    const { apres, avant } = parsed.data;

    const client = await prisma.user.findUnique({
      where: { id },
      select: { id: true, firstName: true, lastName: true, customerNumber: true, status: true },
    });
    if (!client) return reply.code(404).send({ error: "Client introuvable" });

    reply.header("Cache-Control", "no-store");

    const fil = await prisma.conversation.findUnique({
      where: { userId: id },
      select: {
        id: true,
        status: true,
        lastSeq: true,
        lastMessageAt: true,
        unreadForClient: true,
        unreadForAdmin: true,
        clientLastReadAt: true,
        adminLastReadAt: true,
      },
    });

    const enTete = {
      client: {
        id: client.id,
        nom: `${client.firstName} ${client.lastName}`.trim(),
        customerNumber: client.customerNumber,
        statutClient: client.status,
      },
      maxCaracteres: MAX_CARACTERES,
    };

    if (!fil) {
      return {
        ...enTete,
        conversation: vueConversationAdmin(null),
        messages: [],
        incrementiel: apres !== undefined,
        plusAnciens: false,
      };
    }

    let messages: LigneMessage[];
    let plusAnciens = false;

    if (apres !== undefined) {
      messages = await prisma.message.findMany({
        where: { conversationId: fil.id, seq: { gt: apres } },
        orderBy: { seq: "asc" },
        take: PAGE_INCREMENT,
        select: SELECT_MESSAGE,
      });
    } else if (avant !== undefined) {
      const page = await prisma.message.findMany({
        where: { conversationId: fil.id, seq: { lt: avant } },
        orderBy: { seq: "desc" },
        take: PAGE_ANTERIEURE,
        select: SELECT_MESSAGE,
      });
      messages = page.reverse();
      plusAnciens = (messages[0]?.seq ?? 1) > 1;
    } else {
      const page = await prisma.message.findMany({
        where: { conversationId: fil.id },
        orderBy: { seq: "desc" },
        take: PAGE_INITIALE,
        select: SELECT_MESSAGE,
      });
      messages = page.reverse();
      plusAnciens = (messages[0]?.seq ?? 1) > 1;
    }

    return {
      ...enTete,
      conversation: vueConversationAdmin(fil),
      messages: messages.map(vueMessage),
      incrementiel: apres !== undefined,
      plusAnciens,
    };
  });

  /**
   * Le conseiller répond (ou ouvre le fil de sa propre initiative).
   *
   * Le NOM de l'auteur est figé dans le message : c'est ce que lira le client,
   * y compris longtemps après le départ de l'employé.
   *
   * Le client est prévenu dans son espace par une notification — QUI NE REPREND
   * PAS LE TEXTE : une notification s'affiche dans une liste et dans une
   * pastille, la correspondance ne se lit qu'après authentification, dans la
   * messagerie.
   */
  app.post("/api/admin/users/:id/messages", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const parsed = envoiSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Le message est vide ou trop long." });
    }
    const corps = normaliserCorps(parsed.data.corps);
    if (!corps) return reply.code(400).send({ error: "Le message est vide." });
    if (corps.length > MAX_CARACTERES) {
      return reply
        .code(400)
        .send({ error: `Le message dépasse ${MAX_CARACTERES} caractères.` });
    }

    /* L'adresse et le prénom sont lus ICI plutôt que par une seconde requête
       plus bas : le courriel de notification en a besoin, et une lecture de
       plus sur le chemin de la réponse du conseiller ne se justifierait pas
       pour deux colonnes de la ligne qu'on interroge déjà. */
    const client = await prisma.user.findUnique({
      where: { id },
      select: { id: true, email: true, firstName: true },
    });
    if (!client) return reply.code(404).send({ error: "Client introuvable" });

    const auteur = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { name: true, email: true },
    });

    const conversationId = await assurerFil(id);
    const nomConseiller = auteur?.name?.trim() || auteur?.email || "Votre conseiller";
    const { fil, message } = await ajouterMessage({
      conversationId,
      expediteur: EXPEDITEUR_ADMIN,
      corps,
      adminId: request.auth!.sub,
      adminNom: nomConseiller,
      rouvrir: true,
    });

    await logAdminAction(request.auth!.sub, "REPLY_CLIENT_MESSAGE", "Conversation", fil.id, {
      client: id,
      seq: message.seq,
      // Le texte n'est PAS recopié dans le journal : il vit dans la table des
      // messages, où il est lisible en contexte. Le dupliquer dans un `meta`
      // JSON en ferait une seconde copie, hors de portée d'un droit à
      // l'effacement, et exposée à qui lit le journal d'audit.
      longueur: corps.length,
    });

    await notify(
      id,
      "MESSAGE",
      "Réponse de votre conseiller",
      "Vous avez reçu un message dans votre messagerie sécurisée.",
      "/app/messages.html"
    );

    /* ── COURRIEL AU TITULAIRE ────────────────────────────────────────────
       La notification interne ne se voit qu'une fois connecté ; le courriel
       est ce qui RAMÈNE le client. Il ne dit rien de plus que la notification,
       et surtout PAS le texte du message : un courriel s'affiche en aperçu de
       boîte de réception et sur un écran verrouillé, la correspondance
       bancaire ne se lit qu'après authentification (même règle que
       lib/notifications.ts).

       JAMAIS ATTENDU : notifierParEmail() rend la main immédiatement et avale
       tout. Un serveur d'envoi injoignable ne ralentit ni ne fait échouer la
       réponse du conseiller — au pire le client n'est prévenu que dans son
       espace, exactement comme aujourd'hui.

       REGROUPEMENT — la décision, expliquée :
         · `fil.unreadForClient` vaut 1 quand le client avait TOUT relevé : ce
           message ouvre une salve, il mérite un courriel. À 2, 3, 4… un
           courriel est déjà parti et n'a pas encore été suivi d'effet ; en
           renvoyer un n'apprend rien au destinataire.
         · au-delà de RELANCE, on réécrit quand même : sans cela, un client qui
           laisse traîner ne serait plus jamais prévenu.
         · PLANCHER : jamais deux courriels à moins de 15 minutes, même si le
           client relève son fil entre-temps — c'est ce qui empêche une
           conversation en direct de se doubler d'une rafale de courriels. */
    const premierNonLu = fil.unreadForClient <= 1;
    const depuisDernierCourriel = fil.lastClientEmailAt
      ? Date.now() - fil.lastClientEmailAt.getTime()
      : Number.POSITIVE_INFINITY;
    const courrielDu =
      depuisDernierCourriel >= EMAIL_CONSEILLER_PLANCHER_MS &&
      (premierNonLu || depuisDernierCourriel >= EMAIL_CONSEILLER_RELANCE_MS);

    notifierParEmail(
      "message_conseiller",
      /* Le destinataire est une FONCTION, et c'est ce qui met la pose de la
         date hors du chemin critique : elle s'exécute après le départ de la
         réponse HTTP. Rendre `null` = « on se tait », déjà prévu par le
         mailer.

         L'écriture est un updateMany CONDITIONNEL plutôt qu'un update sec :
         deux réponses simultanées (deux onglets, deux conseillers) verraient
         chacune le même `lastClientEmailAt` et enverraient chacune un
         courriel. Ici, la seconde ne trouve plus de ligne à mettre à jour —
         `count` vaut 0 — et se tait. */
      async () => {
        if (!courrielDu) return null;
        const marque = await prisma.conversation.updateMany({
          where: {
            id: fil.id,
            OR: [
              { lastClientEmailAt: null },
              {
                lastClientEmailAt: {
                  lt: new Date(Date.now() - EMAIL_CONSEILLER_PLANCHER_MS),
                },
              },
            ],
          },
          data: { lastClientEmailAt: new Date() },
        });
        return marque.count === 1 ? client.email : null;
      },
      {
        prenom: client.firstName,
        conseiller: nomConseiller,
        /* Le fil lui-même, pas la page d'accueil : un client connecté arrive
           directement sur sa messagerie. Non connecté, le garde de la page le
           renvoie vers la connexion — aucun contenu n'est exposé au passage. */
        lienEspace: `${baseUrlPublique()}/app/messages.html`,
      }
    );

    reply.header("Cache-Control", "no-store");
    return reply.code(201).send({
      message: vueMessage(message),
      conversation: vueConversationAdmin(fil),
    });
  });

  /** La banque relève le fil d'un client : ses messages passent à « lu ». */
  app.post("/api/admin/users/:id/messages/read", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const maintenant = new Date();
    const fil = await prisma.conversation.findUnique({
      where: { userId: id },
      select: { id: true },
    });
    if (!fil) return reply.send({ ok: true, marques: 0, nonLus: 0 });

    const [marquage] = await prisma.$transaction([
      prisma.message.updateMany({
        where: { conversationId: fil.id, senderType: EXPEDITEUR_CLIENT, readAt: null },
        data: { readAt: maintenant },
      }),
      prisma.conversation.update({
        where: { id: fil.id },
        data: { unreadForAdmin: 0, adminLastReadAt: maintenant },
      }),
    ]);

    reply.header("Cache-Control", "no-store");
    return reply.send({ ok: true, marques: marquage.count, nonLus: 0 });
  });

  /**
   * Classer un fil (ou le rouvrir).
   *
   * « Classé » ne ferme rien au client : il continue d'écrire, et son message
   * rouvre le fil (voir ajouterMessage). C'est un rangement de la corbeille du
   * back-office, pas une porte close — une banque injoignable parce qu'un
   * employé a cliqué « classer » ne serait pas une banque.
   */
  app.post("/api/admin/users/:id/messages/status", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const parsed = z
      .object({ statut: z.enum([STATUT_OUVERTE, STATUT_CLASSEE]) })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Statut attendu : OPEN ou CLOSED." });
    }

    const fil = await prisma.conversation.findUnique({
      where: { userId: id },
      select: { id: true, status: true },
    });
    if (!fil) return reply.code(404).send({ error: "Aucune conversation pour ce client." });

    if (fil.status === parsed.data.statut) {
      return reply.send({ ok: true, statut: fil.status, message: "Aucun changement." });
    }

    await prisma.conversation.update({
      where: { id: fil.id },
      data: { status: parsed.data.statut },
    });

    await logAdminAction(
      request.auth!.sub,
      parsed.data.statut === STATUT_CLASSEE ? "CLOSE_CONVERSATION" : "REOPEN_CONVERSATION",
      "Conversation",
      fil.id,
      { client: id, statutAvant: fil.status }
    );

    return reply.send({
      ok: true,
      statut: parsed.data.statut,
      message:
        parsed.data.statut === STATUT_CLASSEE
          ? "Conversation classée. Le client peut toujours écrire : son message la rouvrira."
          : "Conversation rouverte.",
    });
  });
}

export async function messageRoutes(app: FastifyInstance) {
  // Deux contextes encapsulés, chacun avec son propre garde — même forme que
  // routes/clientDocuments.ts. Un addHook posé à la racine s'appliquerait aux
  // DEUX groupes et laisserait un client atteindre la corbeille du back-office.
  await app.register(clientMessageRoutes);
  await app.register(adminMessageRoutes);
}
