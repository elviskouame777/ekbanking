import type { FastifyInstance, FastifyReply } from "fastify";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireClient, requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram, nomClient } from "../lib/telegram.js";
import { notifierParEmail, baseUrlPublique } from "../lib/mailer.js";
/* ⚠️ LE MÊME CHEMIN QUE LES PIÈCES DU DOSSIER CLIENT, ET C'EST LE POINT LE PLUS
   IMPORTANT DE CE FICHIER APRÈS LA RÈGLE D'INJECTION. Voir § PIÈCES JOINTES
   dans l'en-tête ci-dessous. Aucune écriture de fichier de ce fichier ne
   contourne lib/privateFiles.ts. */
import {
  storePrivateDocument,
  readPrivateDocument,
  deletePrivateDocument,
  nomDeTelechargement,
  normaliserNomDepose,
  PrivateFileError,
  MAX_DOCUMENT_BYTES,
  type PieceStockee,
} from "../lib/privateFiles.js";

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
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * MASQUER PLUTÔT QU'EFFACER — LE BOUTON « VIDER LA CONVERSATION »
 *
 * Le back-office peut retirer des DEUX écrans l'historique d'un fil. Il POSE
 * `Message.hiddenAt` ; il n'émet AUCUN DELETE. Ce n'est pas de la prudence, ce
 * sont trois mécaniques de ce fichier qui l'imposent.
 *
 * 1. LE RANG NE SE RÉATTRIBUE PAS. `seq` est unique dans le fil et sert de
 *    CURSEUR aux deux sondages. `lastSeq` ne recule donc JAMAIS, même quand il
 *    ne reste plus un seul message visible : le faire reculer redistribuerait
 *    un rang qu'un navigateur ouvert connaît déjà, et son `?apres=` sauterait
 *    le message neuf — définitivement, puisque le sondage ne redemande jamais
 *    en arrière.
 *
 * 2. LE FREIN ANTI-INONDATION COMPTE DES LIGNES DE `Message` (voir
 *    ajouterMessage). Un effacement réel rendrait à un client ses 20 jetons
 *    d'envoi en une seconde : le bouton de ménage du conseiller deviendrait un
 *    bouton de déblocage du plafond. ⚠️ COROLLAIRE À NE PAS DÉFAIRE : le
 *    comptage du frein ne filtre PAS `hiddenAt`. C'est le seul endroit du
 *    fichier où un message masqué compte encore.
 *
 * 3. UNE CORRESPONDANCE BANCAIRE EST UNE TRACE. Ce que la banque a écrit à un
 *    titulaire est ce qui se relit en cas de contestation. Le masquage la
 *    laisse en base, la laisse dans l'export RGPD du titulaire
 *    (lib/exportDonnees.ts §7, VOLONTAIREMENT inchangé : le masquage est une
 *    décision d'AFFICHAGE de la banque, pas une amputation du droit d'accès du
 *    client), et il est RÉVERSIBLE — ce qu'un effacement ne serait jamais.
 *
 * CE QUE LA BANQUE PERDRAIT EN EFFAÇANT VRAIMENT : la preuve de ses propres
 * engagements, la capacité de répondre à une réclamation, la cohérence de
 * `lastSeq` avec les curseurs déjà distribués, et l'étanchéité du plafond
 * d'envoi. Le seul gain serait quelques kilo-octets.
 *
 * ── CE QUI EST REMIS D'APLOMB À CHAQUE MASQUAGE (realignerFil) ─────────────
 * `unreadForClient` / `unreadForAdmin` recomptés sur les messages VISIBLES —
 * sans quoi une pastille annoncerait des messages qui ne s'affichent plus ;
 * `lastPreview`, `lastSenderType`, `lastMessageAt` recalculés sur le dernier
 * message visible — sans quoi la corbeille garderait un aperçu fantôme.
 * NE SONT PAS TOUCHÉS : `lastSeq` (§1) et `lastClientEmailAt` (le rabaisser
 * rouvrirait la vanne à courriels de regroupement).
 *
 * ── ET L'ÉCRAN DÉJÀ OUVERT ? ──────────────────────────────────────────────
 * Le sondage ne demande que « la suite » : une disparition lui est
 * structurellement invisible, et un onglet ouvert continuerait d'afficher des
 * bulles fantômes jusqu'au rechargement. D'où `Conversation.messagesHiddenSeq`,
 * servi aux deux frontends (`masqueeJusqua`) : ils le comparent d'un tour à
 * l'autre et reconstruisent le fil quand il change. C'est le SEUL signal de
 * retrait de ce protocole.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * PIÈCES JOINTES — UN SEUL CHEMIN DE FICHIER DANS TOUT LE PRODUIT
 *
 * Un titulaire joint un RIB, une fiche de paie, la photo d'un chèque ; un
 * conseiller renvoie une attestation. C'est aussi sensible qu'une pièce du
 * dossier client, et cela emprunte donc EXACTEMENT le même chemin :
 * lib/privateFiles.ts. Ouvrir un second chemin, plus faible, pour la même
 * sensibilité aurait été le pire choix possible — d'autant que le premier a
 * déjà été audité et corrigé.
 *
 * CE QUE CE CHEMIN GARANTIT, ET QU'AUCUNE LIGNE D'ICI NE CONTOURNE :
 *  1. LE TYPE EST DÉDUIT DES OCTETS. Les signatures binaires (%PDF, ffd8ff,
 *     89504e470d0a1a0a) sont le SEUL juge. Le `Content-Type` d'une partie
 *     multipart est une chaîne que l'émetteur écrit à sa guise : un exécutable
 *     Windows, une page HTML porteuse de script et un fichier HTA passaient
 *     tous sous l'étiquette « image/png » avant ce contrôle.
 *  2. LE CONTENU EST CHIFFRÉ AU REPOS (cadre EKB1 + AES-256-GCM), avec une clé
 *     DISTINCTE de celle des cartes.
 *  3. LE NOM VIENT DU SERVEUR. Ni le nom sur le disque (32 hexadécimaux), ni
 *     le nom du `Content-Disposition` (composé par nomDeTelechargement à partir
 *     du RANG du message et de l'extension RÉELLE), ni même le nom AFFICHÉ
 *     (radical nettoyé + extension réelle) ne sont repris tels quels du client.
 *  4. RIEN N'ATTERRIT DANS uploads/, servi publiquement.
 *
 * ── QUI PEUT RELIRE UNE PIÈCE JOINTE, ET JUSQU'À QUAND ────────────────────
 *
 * QUI. Deux routes, deux gardes, et pas une de plus :
 *  · le TITULAIRE PROPRIÉTAIRE DU FIL. `GET /api/client/messages/:id/piece`
 *    est la PREMIÈRE route cliente de ce fichier à accepter un identifiant :
 *    télécharger exige de désigner quelque chose. La propriété « il n'y a pas
 *    de surface d'IDOR du tout » cesse donc d'être vraie ici, et elle est
 *    remplacée par une clause qui REMONTE JUSQU'AU PORTEUR DU JETON EN UNE
 *    SEULE EXPRESSION — `conversation: { userId: request.auth!.sub }` —, jamais
 *    par une vérification en deux temps qu'un remaniement pourrait dissocier.
 *    L'identifiant employé est celui du MESSAGE, déjà servi dans chaque bulle :
 *    aucun second identifiant n'est mis en circulation. La pièce d'un autre
 *    titulaire est indiscernable d'une pièce inexistante : 404.
 *  · TOUT ADMINISTRATEUR. C'est déjà le régime des pièces du dossier, et c'est
 *    le métier du conseiller — il n'y a pas de conseiller attitré en base
 *    (schema.prisma), n'importe qui au guichet doit pouvoir traiter le dossier.
 *    La contrepartie est la TRACE : `DOWNLOAD_MESSAGE_ATTACHMENT` est journalisé
 *    comme l'est déjà l'ouverture d'une carte d'identité. Sans elle, rien ne
 *    distinguerait un examen légitime d'un employé qui feuillette.
 *    ⚠️ La LECTURE DU FIL, elle, reste non journalisée (elle est sondée toutes
 *    les 30 s et noierait AuditLog) : c'est l'OUVERTURE DU FICHIER qui est un
 *    acte, pas l'affichage de la conversation.
 *
 * CONVERSATION MASQUÉE. La pièce jointe SUIT SON MESSAGE, sans exception :
 * `hiddenAt` la retire des deux écrans ET des deux routes de téléchargement,
 * `/restore` la ramène, le fichier reste sur le disque, chiffré. Trois raisons,
 * toutes tirées du code au-dessus : le masquage est RÉVERSIBLE, le frein
 * compte les lignes masquées, et l'export RGPD les rend au titulaire. Détruire
 * le fichier au masquage rendrait « Rétablir » MENTEUR — or c'est exactement ce
 * qui rend « Vider » supportable.
 *
 * JUSQU'À QUAND. Aucune durée de conservation n'est écrite ni appliquée dans ce
 * produit (schema.prisma le dit). Ce n'était pas grave tant que chaque fichier
 * avait un chemin d'effacement ; une pièce jointe héritant de l'immuabilité du
 * message n'en aurait eu AUCUN — elle aurait été le premier fichier du système
 * dans ce cas, alors qu'une pièce du dossier, elle, s'efface (motif écrit
 * obligatoire, journal). D'où `DELETE /api/admin/messages/:id/piece` : elle
 * efface LE FICHIER et vide `attachmentStoredName`, et elle LAISSE le message —
 * corps, rang, horodatage, nom du fichier. La correspondance reste une trace ;
 * seul l'objet sensible s'en va. Réponse à « jusqu'à quand » : jusqu'à ce que
 * la banque l'efface, et il existe désormais un geste pour cela.
 *
 * ── LE FREIN ANTI-INONDATION N'EST PAS DÉRÉGLÉ, ET C'EST DÉLIBÉRÉ ─────────
 * UNE pièce jointe = UNE ligne `Message`, jamais deux. Une seconde ligne (ou
 * une table fille comptée par le même frein) aurait doublé le plafond sans
 * qu'une ligne de code ne change : 120 envois simultanés en auraient laissé
 * passer 40 au lieu de 20.
 * Et l'ÉCRITURE SUR LE DISQUE SE FAIT AVANT LA TRANSACTION, jamais dedans :
 * une transaction interactive Prisma tient une connexion, y loger une E/S de
 * 5 Mo la retiendrait pendant tout l'écrit — sur la ligne même que tous les
 * envois concurrents attendent. Conséquence à ne pas oublier : quand le frein
 * lève, la transaction est annulée mais LE FICHIER EST DÉJÀ SUR LE DISQUE. Il
 * est donc effacé dans le `catch` du 429. Sans cela, 120 envois simultanés
 * laisseraient 100 fichiers chiffrés orphelins pour 20 messages acceptés.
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

/* ─── PIÈCES JOINTES : ce qui est servi aux deux frontends ─────────────────
   Le plafond et la liste des formats voyagent dans CHAQUE réponse de lecture,
   comme `maxCaracteres`. Les écrans s'y alignent au lieu de tenir leur propre
   copie, qui dériverait — c'est déjà la règle du plafond de caractères, et
   c'est ce qui garantit qu'un format ajouté dans lib/privateFiles.ts n'oblige
   pas à modifier deux pages HTML. Le SERVEUR reste seul juge : le contrôle
   d'écran ne fait qu'éviter un aller-retour inutile. */
const PIECES_JOINTES = {
  maxOctets: MAX_DOCUMENT_BYTES,
  /** Ce que le client peut proposer dans son sélecteur (`accept`). */
  extensions: [".pdf", ".jpg", ".jpeg", ".png"],
  /** Idem, côté type MIME — indicatif : les OCTETS tranchent au dépôt. */
  types: ["application/pdf", "image/jpeg", "image/png"],
  /** Phrase affichée sous le bouton de dépôt. */
  libelle: "PDF, JPEG ou PNG, 5 Mo au plus",
} as const;

/** Longueur du nom de fichier AFFICHÉ (le nom téléchargé, lui, est composé). */
const LONGUEUR_NOM_PIECE = 100;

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

/* ─────────────────────────────────────────────────────────────
   NORMALISATION DU NOM D'UNE PIÈCE JOINTE

   ⚠️ RÈGLE I, ÉTENDUE AUX NOMS DE FICHIERS. Le filtre lui-même a QUITTÉ ce
   fichier : il vit maintenant dans lib/privateFiles.ts, sous le nom
   normaliserNomDepose(), à côté de la vérification des signatures binaires.

   POURQUOI IL A DÉMÉNAGÉ. Écrit ici, il ne couvrait qu'un tiers du risque :
   les deux autres chemins de dépôt — pièce du dossier client
   (routes/clientDocuments.ts) et justificatif de virement
   (routes/transfers.ts) — enregistraient le nom du déposant tel quel, et le
   back-office l'affichait tel quel, exactement à l'endroit où le conseiller
   décide d'ouvrir. Un seul contrôle pour un seul risque, au même endroit que
   les signatures : c'est le chemin, pas la route, qui doit porter la règle.
   ───────────────────────────────────────────────────────────── */

/**
 * Nom AFFICHÉ d'une pièce jointe. Composé par le SERVEUR, pas par le déposant.
 *
 * L'extension du nom déposé est JETÉE et remplacée par l'extension RÉELLE,
 * celle que les octets ont prouvée. Sans cela, un fichier annoncé « photo.png »
 * dont le contenu est un PDF s'afficherait « photo.png » des deux côtés :
 * l'écran contredirait le fichier qu'il sert. Le nom du TÉLÉCHARGEMENT est
 * composé ailleurs (nomDeTelechargement, à partir du rang) et ne dépend pas
 * de celui-ci : deux barrières indépendantes, comme pour les pièces du dossier.
 */
function nomAffichePiece(brut: string | null | undefined, extension: string): string {
  const propre = normaliserNomDepose(brut);
  const radical =
    propre.replace(/\.[A-Za-z0-9]{1,8}$/, "").slice(0, LONGUEUR_NOM_PIECE).trim() || "piece-jointe";
  return `${radical}${extension}`;
}

/** Début du message, conservé sur la conversation pour la corbeille admin.
 *  ⚠️ TEXTE ÉCRIT PAR UN UTILISATEUR : `textContent` côté back-office.
 *
 *  Le nom de la pièce jointe entre dans l'aperçu, et il le fallait : un message
 *  qui ne porte QU'un fichier a un corps vide, et la corbeille affichait alors
 *  « Aucun message » sur un fil où un titulaire venait d'envoyer son RIB. Le
 *  nom est déjà passé par normaliserNomDepose — c'est du texte inerte, et il
 *  descend en `textContent` comme le reste. */
function apercuDe(corps: string, nomPiece?: string | null): string {
  const plat = corps.replace(/\s+/g, " ").trim();
  const texte = plat
    ? nomPiece
      ? `${plat} (pièce jointe)`
      : plat
    : nomPiece
      ? `Pièce jointe : ${nomPiece}`
      : "";
  return texte.length <= LONGUEUR_APERCU ? texte : `${texte.slice(0, LONGUEUR_APERCU - 1)}…`;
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
  attachmentName: string | null;
  attachmentMime: string | null;
  attachmentSize: number | null;
  attachmentDeletedAt: Date | null;
};

/**
 * ⚠️ `attachmentStoredName` N'EST PAS ICI, ET IL NE DOIT JAMAIS Y ENTRER.
 * Même règle que ClientDocument.storedName (routes/clientDocuments.ts, règle 3) :
 * le nom sur le disque ne quitte pas le serveur. Une pièce jointe ne s'obtient
 * que par sa route de téléchargement, qui revérifie l'identité du demandeur.
 * Ce `select` est EXPLICITE justement pour que l'ajout d'un champ oblige à
 * relire cette phrase.
 */
const SELECT_MESSAGE = {
  id: true,
  seq: true,
  senderType: true,
  senderName: true,
  body: true,
  createdAt: true,
  readAt: true,
  attachmentName: true,
  attachmentMime: true,
  attachmentSize: true,
  attachmentDeletedAt: true,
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
    /**
     * PIÈCE JOINTE, ou null. Le téléchargement passe par l'identifiant du
     * MESSAGE (`id`, ci-dessus) : aucun second identifiant ne circule.
     *
     * ⚠️ `nom` EST DU TEXTE VENU D'UN UTILISATEUR, comme `corps`. Il a été
     * nettoyé à l'écriture (bidirectionnel, contrôles) et son extension est
     * celle que les octets ont prouvée — mais il descend en `textContent`, et
     * jamais dans un `innerHTML` ni dans un attribut `href` fabriqué.
     */
    piece: m.attachmentName
      ? {
          nom: m.attachmentName,
          type: m.attachmentMime,
          octets: m.attachmentSize,
          /** false = la banque a effacé le fichier ; la mention, elle, reste. */
          disponible: m.attachmentDeletedAt === null,
          supprimeeAt: m.attachmentDeletedAt,
        }
      : null,
  };
}

/**
 * Colonnes de `Conversation` que lisent les deux projections ci-dessous.
 *
 * Écrit UNE fois et réutilisé partout : c'est ce qui garantit que le signal de
 * masquage (`messagesHiddenSeq`) voyage dans TOUTES les réponses — y compris
 * celle du sondage incrémental, qui est justement la seule que les frontends
 * reçoivent quand l'historique disparaît sous leurs yeux.
 */
const SELECT_CONVERSATION = {
  id: true,
  status: true,
  lastSeq: true,
  lastMessageAt: true,
  lastSenderType: true,
  unreadForClient: true,
  unreadForAdmin: true,
  clientLastReadAt: true,
  adminLastReadAt: true,
  messagesHiddenAt: true,
  messagesHiddenSeq: true,
} as const;

type LigneConversation = {
  status: string;
  lastSeq: number;
  lastMessageAt: Date;
  lastSenderType: string | null;
  unreadForClient: number;
  unreadForAdmin: number;
  clientLastReadAt: Date | null;
  adminLastReadAt: Date | null;
  messagesHiddenAt: Date | null;
  messagesHiddenSeq: number | null;
};

/**
 * « Dernier message » d'un fil qui n'en contient plus aucun de visible.
 *
 * `lastMessageAt` est NON NULLABLE en base (il porte le tri de la corbeille) :
 * après un masquage total il retombe sur la date de création du fil. L'afficher
 * comme « dernier message le … » serait faux. `lastSenderType`, lui, EST nul
 * exactement quand aucun message visible ne subsiste — c'est donc lui qui dit
 * la vérité, et cette règle vaut aussi pour un fil neuf qui n'a jamais servi.
 */
function dateDernierMessage(
  /* Volontairement PLUS LARGE que `LigneConversation` : la fonction ne lit que
     ces deux colonnes, et la corbeille du back-office en projette un jeu
     différent (elle n'a besoin ni des compteurs du client ni de la borne de
     masquage). Exiger la ligne entière l'aurait tenue à l'écart de l'helper —
     c'est exactement ce qui s'était produit. */
  c: Pick<LigneConversation, "lastMessageAt" | "lastSenderType">
): Date | null {
  return c.lastSenderType ? c.lastMessageAt : null;
}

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
      masqueeJusqua: 0,
      masqueeAt: null as Date | null,
    };
  }
  return {
    existe: true,
    statut: c.status,
    /** Dernier numéro d'ordre du fil : c'est le curseur à renvoyer en `?apres=`. */
    dernierSeq: c.lastSeq,
    dernierMessageAt: dateDernierMessage(c),
    /** Messages de la banque que le titulaire n'a pas encore relevés. */
    nonLus: c.unreadForClient,
    /** Dernière relève de la banque (« votre conseiller a lu jusqu'ici »). */
    luParLaBanqueAt: c.adminLastReadAt,
    /**
     * SIGNAL DE RETRAIT. Rang jusqu'auquel l'historique a été masqué par la
     * banque ; 0 = rien de masqué. L'écran compare cette valeur d'un tour de
     * sondage à l'autre : quand elle change, il reconstruit son fil au lieu de
     * garder à l'affichage des bulles qui ne sont plus servies.
     */
    masqueeJusqua: c.messagesHiddenSeq ?? 0,
    /** Date du masquage — ce qui permet à l'écran de DIRE pourquoi il est vide. */
    masqueeAt: c.messagesHiddenAt,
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
      masqueeJusqua: 0,
      masqueeAt: null as Date | null,
    };
  }
  return {
    existe: true,
    id: c.id,
    statut: c.status,
    dernierSeq: c.lastSeq,
    dernierMessageAt: dateDernierMessage(c),
    /** Messages du client que la banque n'a pas encore relevés. */
    nonLus: c.unreadForAdmin,
    luParLeClientAt: c.clientLastReadAt,
    /** Même signal que côté client : voir vueConversationClient. */
    masqueeJusqua: c.messagesHiddenSeq ?? 0,
    masqueeAt: c.messagesHiddenAt,
  };
}

/* ─────────────────────────────────────────────────────────────
   VALIDATION
   ───────────────────────────────────────────────────────────── */

const envoiSchema = z.object({
  corps: z.string().min(1).max(MAX_CARACTERES * 2),
});

/**
 * Envoi MULTIPART (message accompagné d'un fichier).
 *
 * Le corps y est FACULTATIF, et c'est le seul point où les deux formes
 * diffèrent : « voici mon RIB » n'a pas à être écrit pour que le RIB parte.
 * `min(1)` du schéma JSON reste, lui, indispensable — un envoi JSON sans corps
 * et sans fichier n'est rien du tout.
 */
const envoiPieceSchema = z.object({
  corps: z.string().max(MAX_CARACTERES * 2).optional(),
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

/**
 * MOTIF ÉCRIT, exigé pour masquer et pour rétablir.
 *
 * Même moule que les trois filets d'adminSecurity.ts : `min(3)` — assez pour
 * refuser un « . » posé pour passer la validation, assez court pour ne pas
 * pousser un conseiller pressé à écrire n'importe quoi de long. Il part dans
 * `AuditLog.meta`, jamais ailleurs, et il ne contient par construction aucun
 * secret : c'est une phrase d'employé, pas une donnée du client.
 */
const motifSchema = z.object({
  motif: z.string().trim().min(3).max(500),
});

/**
 * Motif exigé pour EFFACER une pièce jointe — cinq caractères, pas trois.
 *
 * Le moule n'est pas celui du masquage juste au-dessus, et c'est délibéré :
 * masquer est réversible, effacer un fichier ne l'est pas. On s'aligne donc sur
 * le seul autre geste irréversible du produit qui touche un fichier,
 * `DELETE /api/admin/client-documents/:id` (routes/clientDocuments.ts), qui
 * exige lui aussi cinq caractères. Deux gestes de même gravité, même exigence.
 */
const motifSuppressionSchema = z.object({
  motif: z.string().trim().min(5).max(500),
});

/* ─────────────────────────────────────────────────────────────
   LECTURE D'UNE FENÊTRE DU FIL

   UNE seule fonction pour les DEUX écrans. Les trois branches étaient
   dupliquées mot pour mot dans la route cliente et dans la route admin : c'est
   exactement le genre d'endroit où l'un des deux côtés aurait fini par oublier
   le filtre `hiddenAt`, et où un message masqué serait resté visible du seul
   côté qui compte le moins.
   ───────────────────────────────────────────────────────────── */

/**
 * @param apres  relevé incrémental : ce qui a été écrit après ce rang.
 * @param avant  page antérieure : les messages qui précèdent ce rang.
 *               Les deux sont mutuellement exclusifs (curseurSchema).
 *
 * `plusAnciens` n'est PAS déduit de `messages[0].seq > 1`, et c'est le
 * masquage qui l'a rendu faux : le rang 1 peut avoir été masqué, auquel cas la
 * règle affichait pour toujours un bouton « Messages plus anciens » qui ne
 * rendait rien. On lit donc UN message de plus que la page demandée — le
 * surplus prouve qu'il en reste, sans coûter une seconde requête.
 */
async function lireFenetre(conversationId: string, apres?: number, avant?: number) {
  if (apres !== undefined) {
    const messages = await prisma.message.findMany({
      where: { conversationId, hiddenAt: null, seq: { gt: apres } },
      orderBy: { seq: "asc" },
      take: PAGE_INCREMENT,
      select: SELECT_MESSAGE,
    });
    /* Un relevé incrémental ne dit rien de ce qui précède la première page :
       le frontend ne s'en sert pas non plus (charge.incrementiel). */
    return { messages, plusAnciens: false };
  }

  const taille = avant !== undefined ? PAGE_ANTERIEURE : PAGE_INITIALE;
  const page = await prisma.message.findMany({
    where: {
      conversationId,
      hiddenAt: null,
      ...(avant !== undefined ? { seq: { lt: avant } } : {}),
    },
    orderBy: { seq: "desc" },
    take: taille + 1,
    select: SELECT_MESSAGE,
  });

  return { messages: page.slice(0, taille).reverse(), plusAnciens: page.length > taille };
}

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
  /**
   * PIÈCE JOINTE DÉJÀ ÉCRITE SUR LE DISQUE.
   *
   * ⚠️ DÉJÀ ÉCRITE : cette fonction ouvre une transaction interactive, qui
   * tient une connexion et surtout LE VERROU DE LIGNE de la conversation —
   * celui que tous les envois concurrents attendent. Y loger une écriture de
   * 5 Mo l'y retiendrait pendant tout l'écrit. L'appelant appelle donc
   * storePrivateDocument() AVANT, et efface le fichier si l'on lève ici (le
   * frein annule la transaction, pas le disque).
   */
  piece?: { stocke: PieceStockee; nom: string } | null;
}) {
  const maintenant = new Date();
  const versLaBanque = params.expediteur === EXPEDITEUR_CLIENT;
  const nomPiece = params.piece ? params.piece.nom : null;

  return prisma.$transaction(async (tx) => {
    const fil = await tx.conversation.update({
      where: { id: params.conversationId },
      data: {
        lastSeq: { increment: 1 },
        lastMessageAt: maintenant,
        lastSenderType: params.expediteur,
        lastPreview: apercuDe(params.corps, nomPiece),
        ...(versLaBanque
          ? { unreadForAdmin: { increment: 1 } }
          : { unreadForClient: { increment: 1 } }),
        // Un message rouvre toujours le fil : classé ou non, il attend une suite.
        ...(params.rouvrir ? { status: STATUT_OUVERTE } : {}),
      },
      select: {
        ...SELECT_CONVERSATION,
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
       compteur de non-lus — un envoi refusé ne laisse aucune trace.

       ⚠️ NE JAMAIS AJOUTER `hiddenAt: null` À CE COMPTAGE. C'est le SEUL
       endroit du fichier où un message masqué compte encore, et c'est
       délibéré : sans cela, le bouton « Vider la conversation » du back-office
       rendrait instantanément ses 20 jetons d'envoi à un client qui venait de
       les épuiser — un outil de ménage deviendrait un outil de déblocage du
       plafond. Le frein compte des LIGNES écrites dans la fenêtre, pas des
       lignes affichées ; masquer n'écrit rien, donc masquer ne libère rien.
       C'est aussi la raison pour laquelle le masquage n'est PAS un DELETE :
       un DELETE, lui, relâcherait ce frein sans qu'aucune ligne de code ne
       change (voir l'en-tête, § MASQUER PLUTÔT QU'EFFACER). */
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
        /* UNE SEULE LIGNE, PIÈCE JOINTE COMPRISE. Le frein ci-dessus compte des
           lignes de cette table : une seconde ligne pour le fichier aurait
           doublé le plafond sans qu'un caractère du comptage ne change. */
        ...(params.piece
          ? {
              attachmentStoredName: params.piece.stocke.storedName,
              attachmentName: params.piece.nom,
              // Type PROUVÉ PAR LES OCTETS, jamais celui annoncé au dépôt.
              attachmentMime: params.piece.stocke.mimeType,
              attachmentSize: params.piece.stocke.sizeBytes,
            }
          : {}),
      },
      select: SELECT_MESSAGE,
    });

    return { fil, message };
  });
}

/* ─────────────────────────────────────────────────────────────
   REMETTRE LE FIL D'APLOMB APRÈS UN MASQUAGE (ou un rétablissement)

   Les colonnes dénormalisées de `Conversation` sont écrites par
   ajouterMessage() en INCRÉMENTS. Dès qu'un message cesse d'être servi, ces
   incréments décrivent un fil qui n'existe plus : une pastille annonce des
   messages qui ne s'afficheront pas, et la corbeille garde l'aperçu d'un
   message retiré. On ne les décrémente pas — on les RECALCULE, comme le font
   déjà les deux relèves « lu » (remise à zéro autoritaire) : une dérive
   éventuelle ne survit alors à aucun masquage.
   ───────────────────────────────────────────────────────────── */

/**
 * @param marque  état de masquage à écrire sur la conversation.
 *                `{ null, null }` pour un rétablissement.
 *
 * ⚠️ CE QUE CETTE FONCTION NE TOUCHE PAS, ET POURQUOI :
 *  · `lastSeq` — il distribue les rangs et sert de curseur aux deux sondages.
 *    Le faire reculer réattribuerait un rang déjà connu d'un navigateur
 *    ouvert, dont le `?apres=` sauterait alors le message neuf. Un fil vidé
 *    reprend donc à `lastSeq + 1`, et c'est la bonne réponse.
 *  · `lastClientEmailAt` — c'est l'horloge de regroupement des courriels
 *    « votre conseiller vous a écrit ». La rabaisser rouvrirait la vanne :
 *    vider une conversation enverrait un courriel de plus au titulaire.
 *  · `status` — masquer n'est pas classer. Les deux gestes ont chacun leur
 *    bouton, et confondre les deux ferait disparaître un fil de la corbeille
 *    au moment précis où le conseiller vient d'agir dessus.
 */
async function realignerFil(
  tx: Prisma.TransactionClient,
  conversationId: string,
  creeLe: Date,
  marque: { messagesHiddenAt: Date | null; messagesHiddenSeq: number | null }
) {
  const dernier = await tx.message.findFirst({
    where: { conversationId, hiddenAt: null },
    orderBy: { seq: "desc" },
    /* `attachmentName` est lu ICI pour la même raison qu'il entre dans
       apercuDe() : un message qui ne porte QU'un fichier a un corps vide, et
       la corbeille afficherait « Aucun message » sur un fil où le titulaire
       vient d'envoyer son RIB. Les deux chemins qui écrivent `lastPreview` —
       ajouterMessage() et celui-ci — doivent composer la MÊME phrase, sans
       quoi un masquage suivi d'un rétablissement changerait l'aperçu. */
    select: { senderType: true, body: true, createdAt: true, attachmentName: true },
  });

  /* Les non-lus se recomptent sur les messages VISIBLES et NON RELEVÉS, de
     chaque côté. Séquentiels et non en Promise.all : une transaction
     interactive Prisma tient une seule connexion, la paralléliser n'achète
     rien et brouille l'ordre des verrous. */
  const nonLusAdmin = await tx.message.count({
    where: { conversationId, hiddenAt: null, senderType: EXPEDITEUR_CLIENT, readAt: null },
  });
  const nonLusClient = await tx.message.count({
    where: { conversationId, hiddenAt: null, senderType: EXPEDITEUR_ADMIN, readAt: null },
  });

  return tx.conversation.update({
    where: { id: conversationId },
    data: {
      unreadForAdmin: nonLusAdmin,
      unreadForClient: nonLusClient,
      lastSenderType: dernier ? dernier.senderType : null,
      lastPreview: dernier ? apercuDe(dernier.body, dernier.attachmentName) : null,
      /* Non nullable en base : sans message visible, le fil retombe sur sa
         propre date d'ouverture. Il redescend donc au fond de la corbeille
         plutôt que d'y trôner vide — et les projections n'affichent pas cette
         date comme « dernier message » (voir dateDernierMessage). */
      lastMessageAt: dernier ? dernier.createdAt : creeLe,
      ...marque,
    },
    select: SELECT_CONVERSATION,
  });
}

/* ═════════════════════════════════════════════════════════════
   PIÈCES JOINTES — TRANSPORT, ÉCRITURE, RESTITUTION

   Trois fonctions, écrites UNE fois et utilisées par les deux côtés : c'est
   ce qui garantit qu'un client et un conseiller déposent par le même contrôle
   et relisent par les mêmes en-têtes. Les dupliquer, c'est laisser l'un des
   deux côtés perdre un jour le contrôle des signatures.
   ═════════════════════════════════════════════════════════════ */

/** Ce qu'un envoi apporte, quel que soit son emballage (JSON ou multipart). */
type EnvoiRecu =
  | { ok: true; corps: string; fichier: Buffer | null; nomDepose: string | null }
  | { ok: false; code: number; error: string };

/**
 * Lit un envoi, en JSON **ou** en multipart, et rend la même forme dans les
 * deux cas. N'ÉCRIT RIEN sur le disque : elle rend des octets en mémoire, et
 * c'est l'appelant qui décide — après ses propres validations — de les
 * confier à storePrivateDocument(). Cet ordre n'est pas cosmétique : il fait
 * qu'un refus pour message trop long ne laisse aucun fichier derrière lui.
 *
 * ⚠️ DEUX LIMITES DE TAILLE, ET IL FAUT LES DEUX.
 *  · `request.file({ limits })` relève à 5 Mo la limite globale de 4 Mo posée
 *    par server.ts — elle vaut pour CETTE requête seulement.
 *  · `file.file.truncated` est revérifié malgré cela : sans ce second
 *    contrôle, un fichier trop gros peut être enregistré AMPUTÉ, sans la
 *    moindre erreur, et le destinataire ouvre une image illisible. C'est
 *    exactement le filet de routes/clientDocuments.ts, reproduit à l'identique.
 */
async function lireEnvoi(request: {
  isMultipart(): boolean;
  body: unknown;
  file(options?: { limits?: { fileSize?: number } }): Promise<
    | {
        filename?: string;
        file: { truncated: boolean };
        fields: unknown;
        toBuffer(): Promise<Buffer>;
      }
    | undefined
  >;
}): Promise<EnvoiRecu> {
  const tropGros = `Fichier trop volumineux (${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo au maximum).`;

  if (!request.isMultipart()) {
    const parsed = envoiSchema.safeParse(request.body);
    if (!parsed.success) {
      return { ok: false, code: 400, error: "Le message est vide ou trop long." };
    }
    return { ok: true, corps: normaliserCorps(parsed.data.corps), fichier: null, nomDepose: null };
  }

  const file = await request.file({ limits: { fileSize: MAX_DOCUMENT_BYTES } }).catch(() => null);
  if (!file) {
    return {
      ok: false,
      code: 400,
      error: "Aucun fichier reçu. Joignez un fichier, ou envoyez votre message sans pièce jointe.",
    };
  }

  let buffer: Buffer;
  try {
    buffer = await file.toBuffer();
  } catch {
    return { ok: false, code: 413, error: tropGros };
  }
  if (file.file.truncated) return { ok: false, code: 413, error: tropGros };

  /* Le champ texte est lu DANS les parties multipart. Les frontends l'écrivent
     AVANT le fichier — busboy remplit `fields` au fil de l'analyse, et une
     partie postérieure au fichier ne serait pas garantie présente ici. */
  const champs = (file.fields ?? {}) as Record<string, { value?: unknown } | undefined>;
  const brut = champs.corps && typeof champs.corps.value === "string" ? champs.corps.value : "";
  const parsed = envoiPieceSchema.safeParse({ corps: brut });
  if (!parsed.success) {
    return { ok: false, code: 400, error: "Le message accompagnant la pièce jointe est trop long." };
  }

  return {
    ok: true,
    corps: normaliserCorps(parsed.data.corps ?? ""),
    fichier: buffer,
    // Nom DÉPOSÉ, jamais utilisé tel quel : nomAffichePiece() en tire un
    // radical nettoyé auquel il recolle l'extension RÉELLE.
    nomDepose: typeof file.filename === "string" ? file.filename : null,
  };
}

/**
 * Restitue une pièce jointe. MÊMES EN-TÊTES que routes/clientDocuments.ts, et
 * pour les mêmes raisons : `attachment` (jamais rendu en ligne), une CSP qui
 * n'autorise rien et met le document en bac à sable, `nosniff` pour qu'aucun
 * navigateur ne re-devine le type, `no-store` parce qu'une pièce bancaire n'a
 * rien à faire dans un cache partagé.
 *
 * ⚠️ LE NOM RENDU EST COMPOSÉ ICI, À PARTIR DU RANG DU MESSAGE ET DU TYPE
 * PROUVÉ AU DÉPÔT. Il ne reprend RIEN du déposant — ni `attachmentName`, qui
 * n'est qu'un libellé d'écran. Les en-têtes ci-dessus n'y suffiraient pas : ils
 * gouvernent une navigation, pas un fetch() suivi d'un `a.download`, et c'est
 * précisément par là que passent les deux frontends.
 */
function envoyerPieceJointe(reply: FastifyReply, seq: number, mimeType: string, buffer: Buffer) {
  const nom = nomDeTelechargement(`piece-jointe-${seq}`, mimeType);
  reply.header("Content-Type", mimeType || "application/octet-stream");
  // Composé, donc déjà en ASCII sans guillemet : les deux formes coïncident.
  reply.header(
    "Content-Disposition",
    `attachment; filename="${nom}"; filename*=UTF-8''${encodeURIComponent(nom)}`
  );
  reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Content-Length", String(buffer.length));
  reply.header("Cache-Control", "no-store");
  return reply.send(buffer);
}

/* ═════════════════════════════════════════════════════════════
   ROUTES CLIENT

   AUCUNE n'accepte d'identifiant — À UNE EXCEPTION PRÈS, ET ELLE EST
   ARGUMENTÉE : la route de téléchargement d'une pièce jointe désigne un
   MESSAGE, parce que télécharger exige de désigner quelque chose. Sa garde
   remonte au porteur du jeton en une seule clause (voir l'en-tête du fichier,
   § PIÈCES JOINTES). Partout ailleurs, le fil est celui de request.auth.sub.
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
      select: SELECT_CONVERSATION,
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
        piecesJointes: PIECES_JOINTES,
      };
    }

    const { messages, plusAnciens } = await lireFenetre(fil.id, apres, avant);

    return {
      conversation: vueConversationClient(fil),
      messages: messages.map(vueMessage),
      /** true quand la réponse ne contient QUE la suite (relevé de sondage). */
      incrementiel: apres !== undefined,
      /** true s'il reste des messages avant le premier rendu (`?avant=`). */
      plusAnciens,
      maxCaracteres: MAX_CARACTERES,
      /** Plafond et formats des pièces jointes : l'écran s'y aligne au lieu
       *  d'en tenir une copie, exactement comme pour `maxCaracteres`. */
      piecesJointes: PIECES_JOINTES,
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
    /* JSON ou multipart : une seule route, une seule forme lue. Rien n'est
       encore écrit sur le disque à ce stade — voir lireEnvoi(). */
    const recu = await lireEnvoi(request);
    if (!recu.ok) return reply.code(recu.code).send({ error: recu.error });

    const corps = recu.corps;
    if (!corps && !recu.fichier) {
      return reply.code(400).send({ error: "Votre message est vide." });
    }
    if (corps.length > MAX_CARACTERES) {
      return reply.code(400).send({
        error: `Votre message dépasse ${MAX_CARACTERES} caractères. Découpez-le en plusieurs envois.`,
      });
    }

    const userId = request.auth!.sub;

    /* ── LE FICHIER EST ÉCRIT ICI, ET SEULEMENT ICI ────────────────────────
       APRÈS toutes les validations qui pouvaient refuser (un refus ne laisse
       donc jamais d'orphelin) et AVANT la transaction (une E/S de 5 Mo n'a
       rien à faire sous le verrou de ligne que tous les envois attendent).

       storePrivateDocument() lit les PREMIERS OCTETS et n'accepte que ce
       qu'il reconnaît : un exécutable ou une page HTML annoncés « image/png »
       ressortent ici en PrivateFileError, donc en 400 lisible. Le type qu'il
       renvoie est celui que le contenu PROUVE — c'est lui qu'on enregistre. */
    let piece: { stocke: PieceStockee; nom: string } | null = null;
    if (recu.fichier) {
      try {
        const stocke = await storePrivateDocument(recu.fichier);
        piece = { stocke, nom: nomAffichePiece(recu.nomDepose, stocke.extension) };
      } catch (err) {
        if (err instanceof PrivateFileError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    }

    /* ⚠️ LE FIL NAÎT APRÈS LE DERNIER REFUS POSSIBLE, PAS AVANT.
       assurerFil() était appelé plus haut, avant storePrivateDocument() : un
       titulaire dont le tout premier geste était un fichier refusé pour
       signature invalide sortait en 400 — et laissait derrière lui une
       conversation vide (lastSeq 0, aperçu null), listée dans la corbeille du
       back-office comme un fil réel. Le nettoyage du bloc `catch` ci-dessous ne
       l'attrapait pas : ce refus-là sort plus tôt.
       Descendu ici, le fil ne naît que d'un envoi que le serveur a ACCEPTÉ,
       exactement comme avant l'ajout des pièces jointes. */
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
        piece,
      });
    } catch (erreur) {
      /* ⚠️ LE FREIN ANNULE LA TRANSACTION, PAS LE DISQUE. Le fichier a été
         écrit juste au-dessus, hors transaction : sans cette ligne, 120 envois
         simultanés laisseraient 100 fichiers chiffrés orphelins dans
         PRIVATE_DIR pour 20 messages acceptés. Le même nettoyage vaut pour
         toute autre panne d'écriture — une ligne qui n'existe pas ne doit
         jamais laisser un fichier qui, lui, existe. */
      await deletePrivateDocument(piece?.stocke.storedName);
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

    /* Alerte à l'exploitant, SANS le texte du message NI le nom du fichier :
       ces alertes sortent de l'infrastructure de la banque (lib/telegram.ts,
       en-tête « CONFIDENTIALITÉ ») — et un nom de fichier en dit souvent plus
       long qu'un message (« licenciement.pdf », « ordonnance.jpg »).
       Fire-and-forget : la réponse du client ne l'attend pas. */
    notifierTelegram("message_client", "Message d'un client", async () => [
      { label: "Client", valeur: await nomClient(userId) },
      { label: "Longueur", valeur: `${corps.length} caractères` },
      ...(piece
        ? [{ label: "Pièce jointe", valeur: `${piece.stocke.mimeType}, ${piece.stocke.sizeBytes} octets` }]
        : []),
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
        /* `hiddenAt: null` : on ne déclare pas relevé ce qui n'a pas été
           montré. `readAt` dit « le destinataire l'a pris », et un message
           masqué n'a jamais atteint son écran — le marquer lu inscrirait une
           contre-vérité dans la trace même que le masquage prétend préserver.
           Conséquence voulue : si la banque rétablit l'historique, un message
           jamais relevé redevient un message en attente. */
        where: { conversationId: fil.id, hiddenAt: null, senderType: EXPEDITEUR_ADMIN, readAt: null },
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

  /* ═══════════════════════════════════════════════════════════════════════
     LE TITULAIRE RELIT UNE PIÈCE JOINTE DE SON FIL

     ⚠️ LA SEULE ROUTE CLIENTE DE CE FICHIER QUI ACCEPTE UN IDENTIFIANT.
     Jusqu'ici, la confidentialité n'était pas « protégée » : elle était
     INEXPRIMABLE — aucune route ne permettait de nommer le fil d'un autre.
     Télécharger un fichier oblige à désigner quelque chose, et cette
     propriété-là cesse donc d'être vraie ici. Ce qui la remplace :

      1. UNE SEULE CLAUSE, QUI REMONTE JUSQU'AU PORTEUR DU JETON.
         `conversation: { userId: request.auth!.sub }` est dans le MÊME `where`
         que l'identifiant. Ce n'est pas une vérification en deux temps qu'un
         remaniement pourrait dissocier : il n'existe aucun état intermédiaire
         où la pièce est trouvée mais la propriété pas encore vérifiée.
      2. L'IDENTIFIANT EST CELUI DU MESSAGE, déjà servi dans chaque bulle.
         Aucun second identifiant n'entre en circulation, donc aucune seconde
         chose à garder.
      3. LA PIÈCE D'UN AUTRE EST INDISCERNABLE D'UNE PIÈCE INEXISTANTE : 404
         dans les deux cas, sans un mot de plus. Même règle que
         routes/clientDocuments.ts.
      4. `attachmentStoredName` NE SORT PAS : il est lu ici pour ouvrir le
         fichier, il n'entre dans aucune réponse.

     `hiddenAt: null` : un message masqué par la banque n'est servi à AUCUN des
     deux écrans — sa pièce jointe non plus. La cohérence est le point : si le
     fichier restait téléchargeable, « vider la conversation » ne retirerait
     que le texte, et le lien d'un onglet resté ouvert continuerait de rendre
     la pièce. Rétablir l'historique la ramène ; rien n'est détruit.
     ═══════════════════════════════════════════════════════════════════════ */
  app.get("/api/client/messages/:id/piece", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }

    const message = await prisma.message.findFirst({
      where: {
        id,
        hiddenAt: null,
        // ⚠️ NE JAMAIS SÉPARER CETTE LIGNE DE L'IDENTIFIANT CI-DESSUS.
        conversation: { userId: request.auth!.sub },
      },
      select: {
        seq: true,
        attachmentStoredName: true,
        attachmentMime: true,
        attachmentName: true,
        attachmentDeletedAt: true,
      },
    });
    if (!message || !message.attachmentName) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }

    /* 410 et non 404 : le message existe, la pièce a EXISTÉ, et le titulaire a
       le droit de savoir laquelle des deux choses est vraie. Un 404 laisserait
       croire à une panne. */
    if (message.attachmentDeletedAt || !message.attachmentStoredName) {
      return reply.code(410).send({
        error:
          "Cette pièce jointe a été supprimée du serveur par votre banque. " +
          "Le message, lui, est conservé. Votre conseiller peut vous la redemander.",
      });
    }

    try {
      const buffer = await readPrivateDocument(message.attachmentStoredName);
      return envoyerPieceJointe(reply, message.seq, message.attachmentMime ?? "", buffer);
    } catch {
      // Le chemin sur le disque n'est JAMAIS divulgué, même dans une erreur.
      return reply.code(404).send({ error: "Pièce jointe introuvable sur le serveur." });
    }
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
        messagesHiddenAt: true,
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
        /* PAS `f.lastMessageAt` BRUT. Sur un fil entièrement masqué, cette
           colonne — non nullable, elle porte le tri ci-dessus — retombe sur la
           date d'OUVERTURE du fil (realignerFil). La rendre telle quelle faisait
           annoncer à la corbeille « dernier message le 9 août à 08:44 », dans
           l'aria-label comme à l'écran, alors qu'aucun message n'a été écrit ce
           jour-là et que la ligne affichait au même instant « Aucun message ».
           La vue de détail, elle, passait déjà par l'helper : les deux écrans se
           contredisaient. Le tri, lui, reste bien sur `lastMessageAt` — c'est ce
           qui fait redescendre un fil vidé au fond de la corbeille. */
        dernierMessageAt: dateDernierMessage(f),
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
        /* Un fil sans aperçu peut vouloir dire deux choses très différentes :
           « personne n'a jamais écrit » ou « l'historique a été masqué ». La
           corbeille doit les distinguer, sinon un conseiller croit avoir perdu
           une conversation qu'il a lui-même rangée. */
        masqueeAt: f.messagesHiddenAt,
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
      select: SELECT_CONVERSATION,
    });

    const enTete = {
      client: {
        id: client.id,
        nom: `${client.firstName} ${client.lastName}`.trim(),
        customerNumber: client.customerNumber,
        statutClient: client.status,
      },
      maxCaracteres: MAX_CARACTERES,
      /** Mêmes plafond et formats que côté client : un conseiller qui répond
       *  avec une attestation passe par le même contrôle de signatures. */
      piecesJointes: PIECES_JOINTES,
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

    const { messages, plusAnciens } = await lireFenetre(fil.id, apres, avant);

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

    /* Même lecture que côté client : JSON ou multipart, une seule forme. Le
       conseiller peut donc renvoyer une attestation, un relevé, un formulaire
       — par le MÊME contrôle de signatures et le MÊME chiffrement au repos. */
    const recu = await lireEnvoi(request);
    if (!recu.ok) return reply.code(recu.code).send({ error: recu.error });

    const corps = recu.corps;
    if (!corps && !recu.fichier) return reply.code(400).send({ error: "Le message est vide." });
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

    /* Le fichier est écrit APRÈS les validations et AVANT la transaction —
       même ordre et mêmes raisons que côté client. */
    let piece: { stocke: PieceStockee; nom: string } | null = null;
    if (recu.fichier) {
      try {
        const stocke = await storePrivateDocument(recu.fichier);
        piece = { stocke, nom: nomAffichePiece(recu.nomDepose, stocke.extension) };
      } catch (err) {
        if (err instanceof PrivateFileError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    }

    let ecrit;
    try {
      ecrit = await ajouterMessage({
        conversationId,
        expediteur: EXPEDITEUR_ADMIN,
        corps,
        adminId: request.auth!.sub,
        adminNom: nomConseiller,
        rouvrir: true,
        piece,
      });
    } catch (erreur) {
      /* Pas de frein anti-inondation sur la réponse du conseiller, mais la
         règle « aucun fichier sans ligne » vaut tout autant : une panne
         d'écriture ne doit pas laisser d'orphelin dans PRIVATE_DIR. */
      await deletePrivateDocument(piece?.stocke.storedName);
      throw erreur;
    }
    const { fil, message } = ecrit;

    await logAdminAction(request.auth!.sub, "REPLY_CLIENT_MESSAGE", "Conversation", fil.id, {
      client: id,
      seq: message.seq,
      // Le texte n'est PAS recopié dans le journal : il vit dans la table des
      // messages, où il est lisible en contexte. Le dupliquer dans un `meta`
      // JSON en ferait une seconde copie, hors de portée d'un droit à
      // l'effacement, et exposée à qui lit le journal d'audit.
      longueur: corps.length,
      /* La PRÉSENCE d'une pièce est un fait de l'acte, pas son contenu : elle
         est journalisée, son nom ne l'est pas (il vit sur la ligne du message,
         lisible en contexte, et il est souvent plus parlant que le message). */
      pieceJointe: piece ? piece.stocke.mimeType : null,
    });

    await notify(
      id,
      "MESSAGE",
      "Réponse de votre conseiller",
      /* La PRÉSENCE d'un document est annoncée, son NOM ne l'est pas : une
         notification s'affiche dans une liste et sur un écran verrouillé, et
         un nom de fichier en dit souvent plus long qu'un message. La
         correspondance ne se lit qu'après authentification. */
      piece
        ? "Vous avez reçu un message accompagné d'un document dans votre messagerie sécurisée."
        : "Vous avez reçu un message dans votre messagerie sécurisée.",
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
        /* `hiddenAt: null` — même raison que côté client : la banque ne
           déclare pas avoir lu ce que son propre écran ne lui a pas montré. */
        where: { conversationId: fil.id, hiddenAt: null, senderType: EXPEDITEUR_CLIENT, readAt: null },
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

  /* ═══════════════════════════════════════════════════════════════════════
     VIDER UNE CONVERSATION — et la rétablir

     Les deux routes ci-dessous sont symétriques : même motif écrit exigé,
     même journal d'audit, même notification au titulaire, même réalignement
     des compteurs. La raison de la symétrie est simple : les deux gestes
     changent ce que le CLIENT voit de sa propre correspondance, et un geste
     qui change l'écran de quelqu'un sans qu'il en soit informé n'a pas sa
     place dans une banque.

     Pourquoi le titulaire est notifié DANS SON ESPACE et pas par courriel :
     ce n'est pas un événement de sécurité — rien n'est ouvert, aucun secret
     ne change, personne n'entre nulle part. La notification n'a donc pas à
     courir après le client avant qu'un intrus n'agisse (c'est l'argument qui
     justifie l'e-mail dans adminSecurity.ts, il ne s'applique pas ici). Elle
     doit seulement être là quand il revient — et elle explique un écran vide
     qui, sans elle, serait inquiétant.
     ═══════════════════════════════════════════════════════════════════════ */

  /**
   * Retire de l'affichage — des DEUX côtés — les messages déjà échangés.
   *
   * RIEN N'EST SUPPRIMÉ : voir l'en-tête du fichier, § MASQUER PLUTÔT
   * QU'EFFACER. Ni le rang, ni le frein anti-inondation, ni la trace.
   *
   * LA BORNE EST PRISE SOUS LE VERROU DE LIGNE de la conversation, et c'est
   * la seule chose qui rende l'opération exacte : un client peut écrire à la
   * milliseconde où le conseiller clique. Sans verrou, ce message-là serait
   * masqué sans avoir jamais été lu — la banque effacerait de son propre écran
   * une demande qu'elle n'a pas vue passer. Avec le verrou, il obtient un rang
   * SUPÉRIEUR à la borne, reste visible, et le fil rouvre dessus.
   */
  app.post("/api/admin/users/:id/messages/clear", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Indiquez le motif du masquage (3 caractères minimum). Il est journalisé.",
      });
    }
    const motif = parsed.data.motif;

    const existant = await prisma.conversation.findUnique({
      where: { userId: id },
      select: { id: true, createdAt: true },
    });
    if (!existant) {
      return reply.code(404).send({ error: "Aucune conversation pour ce client." });
    }

    const maintenant = new Date();

    const { fil, masques, borne } = await prisma.$transaction(async (tx) => {
      /* VERROU DE LIGNE, pris exactement comme ajouterMessage le prend :
         `SET "lastSeq" = "lastSeq" + 0` ne change rien mais verrouille la
         ligne, donc sérialise cette opération avec les envois concurrents du
         même fil. Sans ce verrou, un envoi qui s'intercale entre la lecture de
         la borne et le recomptage des non-lus verrait son incrément écrasé :
         le message serait visible, mais la pastille du conseiller resterait
         à zéro — un message reçu que personne ne voit arriver. */
      const verrou = await tx.conversation.update({
        where: { id: existant.id },
        data: { lastSeq: { increment: 0 } },
        select: { lastSeq: true, createdAt: true },
      });

      const masquage = await tx.message.updateMany({
        where: { conversationId: existant.id, seq: { lte: verrou.lastSeq }, hiddenAt: null },
        data: { hiddenAt: maintenant },
      });

      const relu = await realignerFil(tx, existant.id, verrou.createdAt, {
        messagesHiddenAt: maintenant,
        messagesHiddenSeq: verrou.lastSeq,
      });

      return { fil: relu, masques: masquage.count, borne: verrou.lastSeq };
    });

    /* Le MOTIF va dans le journal, jamais ailleurs. Le corps des messages n'y
       est PAS recopié : ils sont toujours en base, lisibles en contexte, et
       les dupliquer dans un `meta` JSON en ferait une seconde copie hors de
       portée d'un droit à l'effacement. */
    await logAdminAction(request.auth!.sub, "CLEAR_CLIENT_MESSAGES", "Conversation", existant.id, {
      client: id,
      motif,
      borne,
      masques,
    });

    if (masques > 0) {
      await notify(
        id,
        "MESSAGE",
        "Historique de messagerie archivé",
        "Les messages échangés jusqu'ici avec votre conseiller ne sont plus affichés dans " +
          "votre messagerie sécurisée. Votre banque les a conservés : votre conseiller peut " +
          "vous les retransmettre, et ils figurent dans l'export de vos données.",
        "/app/messages.html"
      );
    }

    reply.header("Cache-Control", "no-store");
    return reply.send({
      ok: true,
      masques,
      conversation: vueConversationAdmin({ ...fil, id: existant.id }),
      message:
        masques > 0
          ? `${masques} message${masques > 1 ? "s" : ""} retiré${masques > 1 ? "s" : ""} des deux écrans. ` +
            "Rien n'est supprimé : vous pouvez rétablir l'historique, et le titulaire en est informé."
          : "Cette conversation n'avait aucun message affiché : rien à retirer.",
    });
  });

  /**
   * Rétablit l'historique masqué. C'est la contrepartie qui rend le bouton
   * « Vider » supportable : un clic malheureux ne détruit rien.
   *
   * Rétablit TOUT ce qui est masqué dans ce fil, pas seulement le dernier
   * masquage. Un fil n'a donc que deux états — « vidé jusqu'au rang N » ou
   * « complet » —, ce qui est le seul modèle qu'un conseiller peut tenir en
   * tête sous la pression d'un appel client.
   */
  app.post("/api/admin/users/:id/messages/restore", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Client introuvable" });
    }

    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Indiquez le motif du rétablissement (3 caractères minimum). Il est journalisé.",
      });
    }
    const motif = parsed.data.motif;

    const existant = await prisma.conversation.findUnique({
      where: { userId: id },
      select: { id: true, createdAt: true, messagesHiddenSeq: true },
    });
    if (!existant) {
      return reply.code(404).send({ error: "Aucune conversation pour ce client." });
    }
    if (existant.messagesHiddenSeq === null) {
      return reply.code(409).send({ error: "Aucun message masqué dans cette conversation." });
    }

    const { fil, retablis } = await prisma.$transaction(async (tx) => {
      const verrou = await tx.conversation.update({
        where: { id: existant.id },
        data: { lastSeq: { increment: 0 } },
        select: { createdAt: true },
      });

      const retablissement = await tx.message.updateMany({
        where: { conversationId: existant.id, hiddenAt: { not: null } },
        data: { hiddenAt: null },
      });

      const relu = await realignerFil(tx, existant.id, verrou.createdAt, {
        messagesHiddenAt: null,
        messagesHiddenSeq: null,
      });

      return { fil: relu, retablis: retablissement.count };
    });

    await logAdminAction(request.auth!.sub, "RESTORE_CLIENT_MESSAGES", "Conversation", existant.id, {
      client: id,
      motif,
      retablis,
    });

    if (retablis > 0) {
      await notify(
        id,
        "MESSAGE",
        "Historique de messagerie rétabli",
        "Les messages précédemment archivés sont de nouveau affichés dans votre messagerie sécurisée.",
        "/app/messages.html"
      );
    }

    reply.header("Cache-Control", "no-store");
    return reply.send({
      ok: true,
      retablis,
      conversation: vueConversationAdmin({ ...fil, id: existant.id }),
      message:
        retablis > 0
          ? `${retablis} message${retablis > 1 ? "s" : ""} rétabli${retablis > 1 ? "s" : ""} des deux côtés.`
          : "Aucun message à rétablir.",
    });
  });

  /* ═══════════════════════════════════════════════════════════════════════
     PIÈCES JOINTES, CÔTÉ BANQUE — LIRE, PUIS POUVOIR EFFACER
     ═══════════════════════════════════════════════════════════════════════ */

  /**
   * Le conseiller ouvre une pièce jointe — ET C'EST TRACÉ.
   *
   * La lecture du FIL, elle, ne l'est pas : cet écran est sondé toutes les
   * 30 s et une trace par relevé noierait AuditLog sous des milliers de lignes
   * qui ne disent rien. Ouvrir un FICHIER est autre chose : c'est un acte
   * ponctuel, décidé, et c'est déjà le régime de la carte d'identité du
   * dossier client (DOWNLOAD_CLIENT_DOCUMENT). Sans cette trace, rien ne
   * distinguerait l'examen d'un dossier d'un employé qui feuillette les pièces
   * d'identité de la clientèle.
   *
   * TOUT administrateur y a accès, et c'est voulu : il n'existe pas de
   * conseiller attitré en base (schema.prisma) — le fil est « client ↔ banque »,
   * n'importe qui au guichet doit pouvoir reprendre un dossier. La trace est la
   * contrepartie de cette latitude, pas un ornement.
   *
   * `hiddenAt: null` s'applique ICI AUSSI, y compris pour un administrateur :
   * « vider la conversation » retire les messages des DEUX écrans, et une
   * pièce qui resterait téléchargeable ferait de ce geste un demi-geste. Le
   * chemin existe et il est écrit : « Rétablir ».
   */
  app.get("/api/admin/messages/:id/piece", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }

    const message = await prisma.message.findUnique({
      where: { id },
      select: {
        seq: true,
        hiddenAt: true,
        attachmentStoredName: true,
        attachmentMime: true,
        attachmentName: true,
        attachmentSize: true,
        attachmentDeletedAt: true,
        conversation: { select: { userId: true } },
      },
    });
    if (!message || !message.attachmentName) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }

    /* 409 et non 404, parce que le conseiller PEUT agir : il lui manque un
       geste, pas un droit. Un 404 l'enverrait chercher une panne. */
    if (message.hiddenAt) {
      return reply.code(409).send({
        error:
          "L'historique de cette conversation est masqué : ses pièces jointes ne sont servies " +
          "à personne, pas plus au back-office qu'au titulaire. Rétablissez l'historique pour " +
          "y accéder — rien n'a été supprimé.",
      });
    }

    if (message.attachmentDeletedAt || !message.attachmentStoredName) {
      return reply.code(410).send({
        error: "Cette pièce jointe a été supprimée du serveur. Le message est conservé.",
      });
    }

    let buffer: Buffer;
    try {
      buffer = await readPrivateDocument(message.attachmentStoredName);
    } catch {
      return reply.code(404).send({ error: "Pièce jointe introuvable sur le serveur." });
    }

    /* Journalisé AVANT l'envoi : une fois le flux binaire parti, plus rien ne
       garantit qu'un travail asynchrone restant s'exécute. Même ordre que
       routes/clientDocuments.ts. */
    await logAdminAction(request.auth!.sub, "DOWNLOAD_MESSAGE_ATTACHMENT", "Message", id, {
      client: message.conversation.userId,
      seq: message.seq,
      /* Le NOM est consigné, pas le contenu : c'est ce qui permet de relire une
         trace six mois plus tard et de savoir de quelle pièce on parlait. Il a
         été nettoyé à l'écriture (bidirectionnel, contrôles). */
      nom: message.attachmentName,
      octets: message.attachmentSize,
    });

    return envoyerPieceJointe(reply, message.seq, message.attachmentMime ?? "", buffer);
  });

  /**
   * EFFACER UNE PIÈCE JOINTE — le seul chemin d'effacement de ce modèle.
   *
   * Aucune route ne supprime un message, et c'est assumé : une correspondance
   * bancaire est une trace, et un client qui pourrait effacer ce qu'il a écrit
   * effacerait aussi la preuve de ce que la banque lui a répondu. Mais une
   * pièce jointe qui héritait telle quelle de cette immuabilité serait le
   * PREMIER FICHIER DU SYSTÈME SANS AUCUN CHEMIN D'EFFACEMENT : une carte
   * d'identité déposée dans le dossier s'efface (motif écrit obligatoire,
   * journal, DELETE /api/admin/client-documents/:id) ; la même carte envoyée
   * par la messagerie serait restée indéfiniment, sans qu'aucune ligne de code
   * ne puisse honorer une demande d'effacement ni une purge de clôture. Il
   * aurait fallu intervenir en base et sur le disque à la main, c'est-à-dire
   * sans la moindre trace.
   *
   * CE QUI PART : le fichier, et le pointeur qui le désignait.
   * CE QUI RESTE : la ligne du message — son corps, son rang, son horodatage,
   * et le NOM du fichier. Les deux écrans disent donc « pièce jointe
   * supprimée le … » au lieu de faire disparaître un échange dont il ne
   * resterait aucune mention. Le message reste, la conversation reste, seule
   * la donnée sensible s'en va.
   *
   * ⚠️ L'ORDRE EST VOULU, et c'est le même arbitrage que clientDocuments.ts :
   * la ligne d'abord, la trace ensuite, le fichier en dernier. Si l'effacement
   * du fichier échoue, il reste un orphelin — ennui mineur, rattrapable, et
   * plus AUCUNE route ne le sert. L'ordre inverse laisserait une ligne qui
   * promet un fichier détruit.
   */
  app.delete("/api/admin/messages/:id/piece", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!idSchema.safeParse(id).success) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }

    const parsed = motifSuppressionSchema.safeParse(request.body);
    if (!parsed.success) {
      /* Une CHAÎNE, pas l'objet zod : un corps absent donne « Required », un
         mot anglais qu'aucun conseiller n'a à lire. */
      return reply.code(400).send({
        error:
          "Un motif écrit est obligatoire pour supprimer une pièce jointe (5 caractères au moins). " +
          "Il est enregistré dans le journal d'audit.",
      });
    }

    const message = await prisma.message.findUnique({
      where: { id },
      select: {
        id: true,
        seq: true,
        senderType: true,
        attachmentStoredName: true,
        attachmentName: true,
        attachmentSize: true,
        attachmentDeletedAt: true,
        conversation: { select: { id: true, userId: true } },
      },
    });
    if (!message || !message.attachmentName) {
      return reply.code(404).send({ error: "Pièce jointe introuvable." });
    }
    if (message.attachmentDeletedAt) {
      return reply
        .code(409)
        .send({ error: "Cette pièce jointe a déjà été supprimée. Rechargez la conversation." });
    }

    /* Revendication CONDITIONNELLE, comme l'examen d'une pièce du dossier :
       deux administrateurs qui cliquent en même temps ne doivent pas produire
       deux effacements ni deux traces. Le second ne trouve plus de ligne. */
    const maintenant = new Date();
    const revendication = await prisma.message.updateMany({
      where: { id: message.id, attachmentDeletedAt: null },
      data: {
        // Le pointeur s'en va AVEC le fichier : la ligne cesse de désigner
        // quoi que ce soit sur le disque, même si l'effacement échoue plus bas.
        attachmentStoredName: null,
        attachmentDeletedAt: maintenant,
      },
    });
    if (revendication.count === 0) {
      return reply
        .code(409)
        .send({ error: "Cette pièce jointe a déjà été supprimée entre-temps. Rechargez la conversation." });
    }

    /* ⚠️ LA TRACE EST ÉCRITE ENTRE LA LIGNE ET LE FICHIER. Avant la ligne, elle
       consignerait des effacements qui n'ont pas eu lieu (le 409 ci-dessus).
       Après le fichier, un journal en panne laisserait une pièce détruite SANS
       AUCUNE TRACE. Ici, le pire cas est une ligne marquée dont le fichier
       survit : rattrapable, et il reste de quoi comprendre. */
    await logAdminAction(request.auth!.sub, "DELETE_MESSAGE_ATTACHMENT", "Message", message.id, {
      client: message.conversation.userId,
      conversation: message.conversation.id,
      seq: message.seq,
      deposePar: message.senderType,
      nom: message.attachmentName,
      octets: message.attachmentSize,
      motif: parsed.data.motif,
    });

    await deletePrivateDocument(message.attachmentStoredName);

    /* Le titulaire est prévenu DANS SON ESPACE — même règle que le masquage :
       ce n'est pas un événement de sécurité (rien ne s'ouvre, aucun secret ne
       change), donc pas de courriel ; mais c'est un changement de SON écran, et
       la banque ne fait pas disparaître une pièce de sa correspondance en
       silence. Le MOTIF ne lui est pas transmis : c'est une phrase d'employé,
       elle va au journal. */
    await notify(
      message.conversation.userId,
      "MESSAGE",
      "Pièce jointe supprimée",
      `Le fichier « ${message.attachmentName} » échangé dans votre messagerie sécurisée a été ` +
        "supprimé du serveur par votre banque. Le message auquel il était joint est conservé.",
      "/app/messages.html"
    );

    reply.header("Cache-Control", "no-store");
    return reply.send({
      ok: true,
      id: message.id,
      supprimeeAt: maintenant,
      message:
        `Pièce jointe « ${message.attachmentName} » effacée du serveur. Le message reste en place, ` +
        "l'acte est journalisé et le titulaire en est informé dans son espace.",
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
