import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, hashPassword } from "../lib/auth.js";
import { requireClientAccessible } from "../lib/scopeUtilisateurs.js";
import { engendrerCodeProvisoire } from "../lib/codeSecret.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram, nomAdmin } from "../lib/telegram.js";
import { alerterSecuriteParEmail } from "../lib/mailer.js";
import { NOMBRE_CODES_SECOURS, compterCodesSecoursRestants } from "../lib/totp.js";
import { attenteConnexionPourNumero, effacerEchecsConnexionPourNumero } from "./auth.js";
import {
  attenteConnexionDuNumero,
  delaiLisible,
  effacerSeauxClavierConnexion,
  effacerSeauxConnexionCode,
  effacerSeauxConnexionMotDePasse,
} from "../lib/authRateLimit.js";

/**
 * PROCÉDURE DE SECOURS DU SECOND FACTEUR — côté back-office.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CETTE ROUTE EXISTE
 *
 * La double authentification est obligatoire : sans elle, personne n'entre. Un
 * client qui perd son téléphone ET ses huit codes de secours n'a donc plus AUCUN
 * chemin vers son argent — il ne peut même pas se connecter pour demander de
 * l'aide, puisque se connecter est précisément ce qu'il n'arrive plus à faire.
 * Sans procédure de secours, la seule issue serait un UPDATE SQL en production
 * sur la base de la banque : sans trace, sans motif, sans notification.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE LE RÉARMEMENT FAIT, ET CE QU'IL NE FAIT PAS
 *
 * Il efface le secret, la date d'activation et les codes de secours, et
 * INCRÉMENTE tokenVersion. Ce dernier point n'est pas cosmétique : si quelqu'un
 * détient une session ouverte sur ce compte — l'hypothèse même qui motive
 * souvent l'appel du client —, retirer le second facteur sans chasser les
 * sessions lui laisserait sa place au chaud. Toutes tombent, y compris celle du
 * titulaire, qui devra se reconnecter.
 *
 * Il ne touche NI au mot de passe, NI au code PIN, NI aux comptes. Et il ne rend
 * pas le compte accessible « au seul mot de passe » : à sa prochaine connexion,
 * le client repassera par l'ENRÔLEMENT FORCÉ (routes/security.ts) et reposera un
 * second facteur avant d'obtenir la moindre session.
 *
 * ⚠️ CETTE DERNIÈRE PHRASE A UNE EXCEPTION DEPUIS LA DISPENSE. Le second facteur
 * n'est plus exigé de TOUS : un conseiller peut dispenser un dossier
 * (2fa/exempt, en bas de ce fichier), et un compte dispensé se connecte bel et
 * bien avec un seul secret. Le réarmement ci-dessus ne pose ni ne retire jamais
 * de dispense — les deux décisions sont distinctes, chacune avec son motif, sa
 * trace et sa notification — mais il ADAPTE ce qu'il annonce : sur un dossier
 * dispensé, promettre un ré-enrôlement obligatoire serait faux.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * LE MOTIF EST OBLIGATOIRE
 *
 * Réinitialiser le second facteur de quelqu'un est l'action la PLUS SENSIBLE du
 * back-office : c'est, littéralement, la marche à suivre d'une prise de contrôle
 * réussie — obtenir le mot de passe, puis appeler la banque en se faisant passer
 * pour le titulaire. Elle doit donc laisser derrière elle une trace MOTIVÉE,
 * relisible des mois plus tard : qui a réarmé, quand, et sur quelle
 * justification. D'où la raison écrite exigée par zod, journalisée (logAdminAction),
 * doublée d'une notification au client et d'une alerte Telegram immédiate.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠️ CHEMIN DES ROUTES
 *
 * Elles vivent sous /api/admin/users/:id/security/2fa — et non sous
 * /api/admin/users/:id/2fa — parce que routes/admin.ts déclarait, à l'origine,
 * un POST /api/admin/users/:id/2fa/reset antérieur et plus faible : ni motif,
 * ni chasse des sessions, et un message devenu FAUX (« le compte se reconnecte
 * avec le seul mot de passe »). Deux déclarations du même couple méthode +
 * chemin font échouer Fastify au démarrage, d'où le chemin distinct.
 *
 * Cette ancienne route a depuis été SUPPRIMÉE de routes/admin.ts : le chemin
 * /api/admin/users/:id/2fa/reset répond désormais 404, et les routes ci-dessous
 * sont les seules à réarmer un second facteur. Le chemin en « /security/ » est
 * conservé tel quel : c'est celui qu'appelle admin-panel/client.html, et c'est
 * lui que visent les règles de lib/authRateLimit.ts.
 */

const resetSchema = z.object({
  /**
   * Motif écrit. `min(3)` plutôt que `min(1)` : une raison d'un seul caractère
   * n'est pas une raison, et c'est cette ligne qu'un contrôle relira dans un an.
   */
  reason: z
    .string()
    .trim()
    .min(3, "Indiquez le motif de la réinitialisation (obligatoire)")
    .max(500, "Motif trop long (500 caractères maximum)"),
});

const CHAMPS = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  totpEnabledAt: true,
  totpSecretEncrypted: true,
  totpBackupCodesHashed: true,
  /**
   * DISPENSE DE SECOND FACTEUR. Une date, jamais un secret. C'est la seule
   * colonne qui distingue « ce client n'a pas ENCORE enrôlé d'application » de
   * « la banque l'a dispensé d'en enrôler une » — les deux ont `totpEnabledAt`
   * à null, et la fiche du conseiller doit dire laquelle des deux il regarde.
   */
  totpExemptedAt: true,
  pinHash: true,
  /** Booléen déduit côté serveur ; l'empreinte elle-même ne sort jamais d'ici. */
  loginCodeHash: true,
  loginCodeUpdatedAt: true,
  /**
   * Une DATE, et rien d'autre : « le titulaire utilise-t-il encore le code
   * PROVISOIRE qu'un conseiller lui a dicté ? ». Même rôle, même forme et même
   * extinction que `passwordResetByAdminAt` ci-dessous — sur l'autre secret.
   */
  loginCodeSetByAdminAt: true,
  /**
   * La DATE DE NAISSANCE, et ce n'est pas de la curiosité : le code que cette
   * route tire au sort doit passer les MÊMES contrôles de trivialité que celui
   * qu'un titulaire choisit lui-même (lib/codeSecret.ts), dont « ce code est-il
   * la date de naissance du dossier ? ». Sans elle, le back-office pourrait
   * poser un code que l'écran du client refuserait — deux règles qui prétendent
   * être la même sans l'être.
   * Elle ne sort JAMAIS d'ici : aucune réponse de ce fichier ne la renvoie.
   */
  birthDate: true,
  /**
   * Une DATE, et rien d'autre : « une réinitialisation administrative est-elle
   * en cours sur ce mot de passe ? ». `passwordHash` reste absent de cette
   * projection et doit le rester — le back-office n'a aucun usage de
   * l'empreinte, et l'envoyer reviendrait à la déposer dans le cache du
   * navigateur du conseiller, où elle s'éprouve hors ligne à loisir.
   */
  passwordResetByAdminAt: true,
  /**
   * Le NUMÉRO CLIENT, et pas seulement l'identifiant interne.
   *
   * C'est sur lui — jamais sur `id` — que sont indexées les ardoises de
   * tentatives des deux portes de connexion (routes/auth.ts et
   * lib/authRateLimit.ts), pour que la suspension d'un numéro inventé soit
   * indiscernable de celle d'un numéro réel. Sans ce champ dans la projection,
   * la réinitialisation du mot de passe ne pouvait ni lire ni lever cette
   * suspension : elle rendait au conseiller un mot de passe que le serveur
   * refusait aussitôt.
   */
  customerNumber: true,
} as const;

/**
 * Suspension de connexion en cours sur ce numéro — ou `null`.
 *
 * Les DEUX compteurs sont interrogés : celui de routes/auth.ts (qui prévient,
 * journalise et notifie) et celui du plugin lib/authRateLimit.ts (qui plafonne).
 * Ils ne se recouvrent pas, et c'est le plugin qui a rendu le 429 mesuré lors de
 * l'audit. Prendre le plus long des deux, sans quoi la fiche annoncerait une
 * levée que le serveur n'accorderait pas encore.
 */
function suspensionDeConnexion(numero: string | null): { jusqua: string; delai: string } | null {
  if (!numero) return null;
  const attente = Math.max(attenteConnexionPourNumero(numero), attenteConnexionDuNumero(numero));
  if (attente <= 0) return null;
  return { jusqua: new Date(Date.now() + attente).toISOString(), delai: delaiLisible(attente) };
}

/* ═══════════════════════════════════════════════════════════════════════════
   MOT DE PASSE PROVISOIRE — ENGENDRÉ ICI, JAMAIS CHOISI PAR LE CONSEILLER

   Le conseiller ne propose rien et ne saisit rien : il lit ce que le serveur a
   tiré. Laisser un humain choisir le mot de passe d'un client, c'est hériter de
   « Banque2026 » sur la moitié des dossiers dépannés — et d'un secret que celui
   qui l'a inventé retrouvera de mémoire dans six mois.

   ALPHABET DICTABLE, et c'est le point le plus important de cette fonction.
   Ni O ni 0, ni I ni 1 ni L : ce secret passe par la VOIX du conseiller et par
   l'oreille d'un client au téléphone. Un « O » entendu pour un zéro et le
   titulaire échoue à entrer avec le mot de passe qu'on vient de lui donner,
   puis épuise les dix essais par quart d'heure attachés à son numéro — la
   procédure de secours produirait alors exactement l'enfermement qu'elle
   soigne. Majuscules seules, pour la même raison : « d comme Daniel, en
   minuscule » ne se dicte pas.

   crypto.randomInt et non Math.random : le tirage est uniforme et non
   prédictible à partir des précédents. 31 caractères possibles sur 12 rangs,
   soit ≈ 59 bits — sans commune mesure avec les 8 caractères minimum qu'exige
   le formulaire d'inscription, et le titulaire n'a pas à le retenir puisqu'on
   l'invite à le changer.
   ═══════════════════════════════════════════════════════════════════════════ */

const ALPHABET_DICTABLE = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function engendrerMotDePasseProvisoire(): string {
  const groupes: string[] = [];
  for (let g = 0; g < 3; g++) {
    let bloc = "";
    for (let i = 0; i < 4; i++) {
      bloc += ALPHABET_DICTABLE[crypto.randomInt(0, ALPHABET_DICTABLE.length)];
    }
    groupes.push(bloc);
  }
  // Groupé par quatre : c'est ce qui rend une dictée au téléphone tenable, et
  // ce qui permet au titulaire de reprendre au groupe suivant sans tout refaire.
  return groupes.join("-");
}

/* ═══════════════════════════════════════════════════════════════════════════
   CODE DE CONNEXION PROVISOIRE — LE TIRAGE VIT DÉSORMAIS DANS lib/codeSecret.ts

   Il était écrit ICI, et il n'y est plus : POST /api/admin/users/:id/approve
   (routes/admin.ts) doit poser la même chose, avec les mêmes contrôles de
   trivialité, sur le dossier qu'elle rend ACTIVE. Deux copies auraient divergé,
   et l'une des deux aurait fini par poser un code que l'écran du titulaire
   refuse. L'encadré qui justifie chaque choix du tirage — six chiffres, alphabet
   imposé, crypto.randomInt, boucle bornée, contrôles repris et contrôles écartés
   — a suivi la fonction : il est au-dessus de `engendrerCodeProvisoire` dans
   lib/codeSecret.ts.
   ═══════════════════════════════════════════════════════════════════════════ */

export async function adminSecurityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /* Multi-banques : TOUTES les routes de ce fichier opèrent sur un
     client via son :id. Un admin affilié ne doit pouvoir toucher que
     les clients de sa banque — sinon l'admin de la banque X pourrait
     réinitialiser le mot de passe d'un client de la banque Y.
     Le hook s'active sur toute route dont les params portent `id`. */
  app.addHook("preHandler", async (request, reply) => {
    const id = (request.params as { id?: string } | undefined)?.id;
    if (!id) return;
    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return reply; /* réponse déjà envoyée par le helper */
  });

  /**
   * État du second facteur d'un client, pour la fiche du back-office.
   *
   * Volontairement pauvre : des booléens, une date, un compteur. Jamais le
   * secret (même chiffré), jamais les empreintes des codes de secours — le
   * panneau d'administration n'a aucun besoin de les voir, et les envoyer
   * reviendrait à les déposer dans le cache du navigateur du conseiller.
   */
  app.get("/api/admin/users/:id/security/2fa", async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    const active = user.totpEnabledAt !== null;
    const dispense = user.totpExemptedAt !== null;
    return reply.send({
      active,
      activeeLe: user.totpEnabledAt,
      /** Secret posé mais jamais confirmé : le client s'est arrêté en chemin. */
      enrolementEnCours: !active && user.totpSecretEncrypted !== null,
      /**
       * PLUS UNE CONSTANTE. Cette valeur était `true` en dur, et c'était exact
       * tant que la connexion exigeait un second facteur de tout le monde.
       * Depuis qu'une dispense existe, un `true` figé ferait dire à la fiche
       * l'inverse de ce que fait le serveur : le conseiller lirait « le compte
       * ne sera JAMAIS accessible au seul mot de passe » sur un dossier où il
       * l'est précisément devenu — par une décision qu'un collègue a prise, et
       * qu'il est le seul à pouvoir remettre en cause.
       *
       * MÊME EXPRESSION que la connexion (`totpExemptedAt !== null` dans
       * routes/auth.ts), lue à la source et non recalculée dans le navigateur.
       */
      obligatoire: !dispense,
      /**
       * LA DISPENSE, telle qu'un conseiller doit la lire : accordée ou non, et
       * depuis quand. Le MOTIF n'est pas ici — il vit dans AuditLog, comme
       * celui des trois autres filets de ce fichier, où il se relit avec le nom
       * de l'auteur du geste et l'heure exacte.
       */
      dispense: { active: dispense, depuisLe: user.totpExemptedAt },
      codesDeSecours: {
        restants: active ? compterCodesSecoursRestants(user.totpBackupCodesHashed) : 0,
        total: NOMBRE_CODES_SECOURS,
      },
      pinDefini: user.pinHash !== null,
      /**
       * Code de connexion à six chiffres. Un booléen et une date, jamais
       * l'empreinte : le conseiller a besoin de savoir si le client peut encore
       * entrer, pas de quoi éprouver son code hors ligne.
       */
      codeDeConnexion: {
        defini: user.loginCodeHash !== null,
        misAJourLe: user.loginCodeUpdatedAt,
        /**
         * Date seule : « le titulaire utilise-t-il encore le code PROVISOIRE
         * qu'un conseiller lui a dicté ? ». Elle s'éteint dès qu'il choisit le
         * sien (routes/auth.ts). Tant qu'elle est renseignée, quelqu'un d'autre
         * connaît le secret qui ouvre ce compte — et la fiche doit le dire.
         */
        poseParConseillerLe: user.loginCodeSetByAdminAt,
      },
      /**
       * CE TITULAIRE PEUT-IL ENCORE ENTRER ? — la question que la fiche pose en
       * premier, et la seule dont la réponse tienne en un booléen.
       *
       * Depuis que l'écran de connexion ne propose plus que le code à six
       * chiffres, une SEULE colonne sépare « dedans » de « dehors » : la
       * présence d'un code. Calculée ICI, à la source, et surtout PAS dans le
       * navigateur à partir de `codeDeConnexion.defini` — ce serait une seconde
       * copie de la règle qui décide qui entre dans cette banque, dans un
       * fichier qu'on ne pense jamais à relire quand on touche à la connexion.
       */
      connexionPossible: user.loginCodeHash !== null,
      /**
       * ÉTAT RÉEL DU MOT DE PASSE — la question que le client nous a posée :
       * « ce n'est plus possible d'entrer ce mot de passe ».
       *
       * ⚠️ `porteDeConnexion` EST DEVENU UNE CONSTANTE, et cette fois c'est la
       * constante qui est vraie. Elle valait `!user.loginCodeHash`, le miroir
       * exact de routes/auth.ts, tant que l'écran de connexion offrait le mot de
       * passe. Cet écran ne l'offre plus : le titulaire entre par son code à six
       * chiffres et par lui seul. Un mot de passe n'ouvre donc PLUS AUCUNE
       * connexion, quel que soit le dossier — y compris sur un dossier sans
       * code, où l'ancienne expression aurait répondu `true` et fait croire au
       * conseiller qu'il tenait là de quoi faire rentrer son client.
       *
       * ⚠️ CETTE CONSTANTE A ÉTÉ UN MENSONGE, ET IL A FALLU LE MESURER POUR LE
       * VOIR. Elle affirmait une porte close que le serveur laissait ouverte :
       * POST /api/auth/client/login n'avait pas été touchée, et sur un dossier
       * ACTIVE sans code elle délivrait une session complète à qui connaissait
       * le numéro et le mot de passe (mesuré : fiche `porteDeConnexion:false` et,
       * au même instant, login → 200, enrôlement → 200, GET /client/profile →
       * 200). Un conseiller lisant cette fiche ne traitait donc pas un mot de
       * passe compromis comme une urgence. Le serveur a été mis en accord avec
       * elle : `porteMotDePasseOuverte` vaut désormais `false` en dur dans
       * routes/auth.ts, et l'encadré qui l'entoure énumère les états pour
       * montrer que la fermeture n'enferme personne — à la condition, livrée
       * dans le même déploiement, que POST /api/admin/users/:id/approve pose un
       * code à tout dossier qu'elle rend ACTIVE.
       *
       * La route POST /api/auth/client/login existe toujours côté serveur, mais
       * elle n'aboutit plus pour personne : elle rend le même 401 uniforme à
       * tous. Aucun écran ne l'appelle. Cette ligne dit donc maintenant, sans
       * écart, ce que fait le serveur.
       *
       * « Ce titulaire peut-il entrer ? » se lit désormais dans
       * `connexionPossible` ci-dessus — et nulle part ailleurs.
       *
       * Il n'y a RIEN à activer ni à désactiver ici : cet état n'est pas un
       * réglage. Un interrupteur « réactiver le mot de passe » n'aurait aucun
       * état d'arrivée sûr, puisqu'il n'existe plus d'écran pour le présenter.
       */
      motDePasse: {
        porteDeConnexion: false,
        /** Date seule : « le titulaire utilise-t-il encore un provisoire dicté ? ». */
        reinitialiseLe: user.passwordResetByAdminAt,
      },
      /**
       * SUSPENSION DE CONNEXION EN COURS — la seule information de cette réponse
       * qui ne vienne pas de la base, et celle qui manquait le plus.
       *
       * Sans elle, le conseiller ne voyait AUCUNE différence entre « le
       * titulaire se trompe de mot de passe » et « le serveur lui refuse tout
       * pendant un quart d'heure parce qu'il a déjà essayé six fois ». Il ne
       * pouvait donc que conclure au mot de passe perdu, et réinitialiser — un
       * secret de plus dicté au téléphone pour un mot de passe qui, lui,
       * fonctionnait très bien.
       *
       * `null` quand rien n'est suspendu : la fiche n'affiche alors rien du
       * tout, plutôt qu'une ligne rassurante de plus à lire.
       *
       * Cette information ne sort QUE d'ici, derrière `requireAdmin`. Elle ne
       * doit jamais être rendue à un anonyme : le 429 de la connexion est
       * volontairement identique pour un numéro réel et pour un numéro inventé,
       * et dire « ce numéro est suspendu » en ferait un oracle d'existence.
       */
      connexionSuspendue: suspensionDeConnexion(user.customerNumber),
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     POSER UN CODE DE CONNEXION — LE FILET QUI MANQUAIT DEPUIS QUE LE MOT DE
     PASSE N'EST PLUS UNE PORTE À L'ÉCRAN

     ─────────────────────────────────────────────────────────────────────────
     CE QUI A CHANGÉ, ET POURQUOI CETTE ROUTE DOIT EXISTER LE MÊME JOUR

     L'écran de connexion (client-app/login.html) ne propose PLUS la connexion
     par mot de passe : le titulaire entre par son code à six chiffres, et par
     lui seul. La route POST /api/auth/client/login n'a pas été supprimée du
     serveur, mais elle N'ABOUTIT PLUS POUR PERSONNE : `porteMotDePasseOuverte`
     y vaut désormais `false` en dur, et tout le monde reçoit le même 401
     uniforme (voir l'encadré qui l'entoure — et pourquoi la fermeture n'enferme
     personne). Dans tout ce qui suit, la porte du mot de passe est donc comptée
     pour ce qu'elle est : FERMÉE, à l'écran comme sur le fil.

     Or le code ne se posait, jusqu'ici, qu'à deux endroits :
       · POST /api/auth/client/register, à l'ouverture du compte (il y est
         obligatoire — tout dossier ouvert depuis est donc en règle) ;
       · l'écran #definir-panel de login.html, atteignable UNIQUEMENT après une
         connexion par MOT DE PASSE.
     Le second chemin disparaît avec le formulaire. MESURÉ au moment du
     chantier : 88 dossiers sur 91 n'avaient aucun code. Sans cette route, ces
     88 titulaires étaient dehors le jour du déploiement, définitivement.

     ⚠️ UN TROISIÈME ENDROIT A ÉTÉ AJOUTÉ DEPUIS, ET IL FALLAIT LE MESURER POUR
     LE VOIR MANQUER : POST /api/admin/users/:id/approve (routes/admin.ts). Le
     tableau ci-dessous n'examinait que des titulaires DÉJÀ existants ; il lui
     manquait la transition qui les FABRIQUE. L'approbation rendait un dossier
     ACTIVE sans jamais regarder `loginCodeHash` — mesuré : 44 dossiers PENDING
     sur 44 étaient sans code, et un dossier tout neuf approuvé se voyait refuser
     par 401 la connexion à l'espace dont sa notification lui annonçait
     l'ouverture. Elle pose désormais un code provisoire dans la MÊME transaction
     que le passage à ACTIVE : elle ne peut donc plus fabriquer les lignes 1, 2,
     7 ni 8, exactement comme cette route-ci.

     ─────────────────────────────────────────────────────────────────────────
     LE TABLEAU DES ÉTATS D'UN TITULAIRE, RÉÉCRIT. C'est le raisonnement qu'on
     relira dans un an, et c'est lui qui autorise cette route à exister.

     M = le titulaire connaît un mot de passe utilisable
     C = un code à six chiffres est posé (loginCodeHash non null)
     F = le second facteur est actif (totpEnabledAt non null)

     ┌───┬───┬───┬───┬──────────────────────────────────────┬──────────────────┐
     │ # │ M │ C │ F │ Par où ce titulaire entre            │ Verdict          │
     ├───┼───┼───┼───┼──────────────────────────────────────┼──────────────────┤
     │ 1 │ ✓ │ ✗ │ ✓ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     │ 2 │ ✓ │ ✗ │ ✗ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     │ 3 │ ✓ │ ✓ │ ✓ │ CODE → second facteur                │ OK, complet      │
     │ 4 │ ✓ │ ✓ │ ✗ │ CODE → enrôlement forcé → session    │ OK, complet      │
     │ 5 │ ✗ │ ✓ │ ✓ │ CODE → second facteur                │ dégradé, DEDANS  │
     │ 6 │ ✗ │ ✓ │ ✗ │ CODE → enrôlement forcé → session    │ dégradé, DEDANS  │
     │ 7 │ ✗ │ ✗ │ ✓ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     │ 8 │ ✗ │ ✗ │ ✗ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     └───┴───┴───┴───┴──────────────────────────────────────┴──────────────────┘

     LA COLONNE M NE DÉCIDE PLUS RIEN. C'est le seul changement, et il est
     total : une SEULE colonne, C, sépare désormais « dedans » de « dehors ».
     Les lignes 1 et 2 sont NEUVES — elles étaient « OK » avant ce chantier.

     Les lignes 5 et 6 restent « dégradées » et non enfermées : la connexion
     marche, c'est la PREUVE FORTE qui manque — celle qu'exigent profile.ts
     (changer d'email, changer son mot de passe), security.ts (poser le PIN,
     enrôler une application, régénérer les codes de secours) et auth.ts
     (changer son propre code à six chiffres). Un titulaire en ligne 5 ou 6
     entre, consulte, demande un virement ; il ne peut pas modifier ses réglages
     de sécurité, ni changer le code que son conseiller lui a dicté. D'où la
     règle d'écran : `password/reset` doit rester offert au MÊME endroit de la
     fiche, et le message dit au conseiller lequel des deux gestes il pose.

     LA QUATRIÈME COLONNE, celle qui n'est pas en base :
     S = la connexion de ce NUMÉRO est suspendue (ardoise de tentatives pleine).
     Elle ferme TOUTES les portes à la fois pendant un quart d'heure ; un
     titulaire en ligne 3 avec S actif n'entre pas davantage qu'un titulaire en
     ligne 7. Seule différence, décisive : S expire tout seul. Voir la levée au
     corps de cette route — sans elle, ce filet rend un code que le serveur
     refuse aussitôt.

     ─────────────────────────────────────────────────────────────────────────
     CE QUE CETTE ROUTE FAIT AU TABLEAU, ÉTAT PAR ÉTAT

       1 → 3     2 → 4     7 → 5     8 → 6     3 → 3   4 → 4   5 → 5   6 → 6

     Elle déplace C de ✗ vers ✓, jamais l'inverse. Elle ne touche ni M ni F :
     les deux autres colonnes sont, littéralement, absentes de son `update`.

       · elle ne peut PAS fabriquer les lignes 1, 2, 7 ni 8 ;
       · elle est la SEULE route de tout le code qui en fasse sortir.

     Le test de contrôle, à réappliquer à toute modification future — et il ne
     vise PLUS seulement ce fichier, c'est précisément ce qui manquait : après
     l'écriture,
         loginCodeHash ≠ null
     doit rester vrai. Ici il l'est trivialement — on vient d'écrire l'empreinte
     d'un code dont le conseiller a la valeur en clair sous les yeux.

     ⚠️ IL S'APPLIQUE AUSSI À TOUTE ROUTE QUI ÉCRIT `status: "ACTIVE"` SUR UN
     User, et pas seulement à celles qui touchent au code. C'est par là que le
     défaut est entré : `approve` ne touchait pas `loginCodeHash`, donc ce test
     ne la regardait pas — et elle fabriquait pourtant des lignes 2 à la chaîne.
     Elle est aujourd'hui la seule route du produit à écrire `status: "ACTIVE"`
     sur un titulaire (il n'existe aucune réactivation d'un dossier suspendu), et
     elle pose un code dans la même transaction. Le jour où une seconde
     apparaît, elle hérite du même contrôle.

     ⚠️ SON COROLLAIRE, ET C'EST L'INVARIANT DU PRODUIT MAINTENANT : plus
     AUCUNE route n'a le droit d'écrire `loginCodeHash: null`. C'est pourquoi
     login-code/reset, juste en dessous, ne le fait plus.

     ─────────────────────────────────────────────────────────────────────────
     ELLE SERT LES DEUX CAS, ET C'EST DÉLIBÉRÉ : PAS DE 409 « IL EN A DÉJÀ UN »

     Ses trois sœurs refusent par 409 quand il n'y a « rien à faire », pour ne
     pas incrémenter tokenVersion gratuitement. Ici, refuser un titulaire qui a
     DÉJÀ un code serait refuser le cas le plus fréquent de tous : le code
     oublié. Avant ce chantier, ce titulaire-là repassait par son mot de passe ;
     ce chemin n'existe plus. Poser un nouveau code est désormais le SEUL
     dépannage possible — et l'écriture rend donc toujours un service, comme
     pour `password/reset`, dont c'est exactement le raisonnement.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI UN CODE PROVISOIRE, ET PAS UNE INVITATION À EN CHOISIR UN

     Un « le client choisira son code à sa prochaine connexion » suppose un
     écran de choix atteignable AVANT session, donc sans premier facteur :
     c'est-à-dire une NEUVIÈME ligne au tableau, et une porte neuve ouverte pour
     réparer une porte fermée. Le chemin existant, PUT /api/auth/client/code-connexion,
     exige `requireClient` ET le mot de passe : par définition inutilisable par
     qui ne peut pas entrer.

     Le provisoire, lui, n'ajoute AUCUNE porte : il renseigne `loginCodeHash`
     avec une valeur que le titulaire connaît. Le tableau ci-dessus est
     inchangé, ligne pour ligne.

     CE QUE CE CHOIX COÛTE, sans le minimiser : le conseiller CONNAÎT ce code,
     et le titulaire en ligne 5 ou 6 ne peut pas le changer seul. D'où les
     contreparties, toutes implémentées ci-dessous :
       · engendré côté serveur, jamais choisi ni influencé par le conseiller ;
       · soumis aux MÊMES contrôles de trivialité que le code d'un titulaire ;
       · rendu EXACTEMENT UNE FOIS, dans le corps de cette réponse. Jamais dans
         AuditLog.meta (le motif y va, le code non), jamais dans un journal,
         jamais dans Telegram, jamais dans l'e-mail, jamais relisible par un
         second GET. La réponse porte `Cache-Control: no-store` ;
       · `loginCodeSetByAdminAt` posée : la fiche du back-office AFFICHE que ce
         code est encore celui d'un conseiller, et le titulaire est invité à le
         remplacer. La colonne s'éteint dès qu'il le fait (auth.ts) ;
       · le titulaire NOTIFIÉ, en interne ET par e-mail — c'est ce qui l'alerte
         si le geste n'est pas de lui ;
       · INCITATION à le changer, jamais BLOCAGE : un verrou « tant que vous
         n'avez pas changé » serait un neuvième état où l'on peut rester coincé.

     ─────────────────────────────────────────────────────────────────────────
     CE QU'ELLE NE TOUCHE PAS, ET C'EST VOULU

     Le SECOND FACTEUR reste exigé à la connexion : cette route n'ouvre que le
     premier. Six chiffres dictés au téléphone ne doivent pas suffire à entrer,
     sinon la procédure de secours deviendrait la marche à suivre d'une prise de
     contrôle. Le MOT DE PASSE n'est pas touché non plus : il reste la preuve
     forte de profile.ts et security.ts, et un titulaire qui le connaît le garde.
     Ni le PIN, ni les comptes, ni la moindre écriture comptable.

     EFFET DE BORD ASSUMÉ : `tokenVersion++` ferme toutes les sessions — y
     compris celle d'un éventuel intrus, souvent l'hypothèse même qui motive
     l'appel — ainsi que les jetons d'enrôlement en vol (15 min) et les défis
     2FA en cours. Le conseiller doit le savoir avant de raccrocher : c'est écrit
     dans le message de retour.

     LE MOTIF EST OBLIGATOIRE, comme pour les quatre filets voisins : donner à
     quelqu'un le moyen d'entrer sur un compte est, littéralement, la marche à
     suivre d'une prise de contrôle réussie. La trace doit être relisible des
     mois plus tard : qui a posé le code, quand, sur quelle justification.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/login-code/set", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    /**
     * SANS NUMÉRO CLIENT, IL N'Y A PAS DE CONNEXION PAR CODE. Le numéro est la
     * première moitié de la saisie, et c'est sur lui — jamais sur `id` — que la
     * disposition du clavier est tirée. Écrire un code sur un dossier qui n'en a
     * pas reviendrait à poser un secret que rien ne peut présenter. La migration
     * 20260807090000 en a attribué un à chaque ligne : ce cas ne devrait pas
     * exister, on le DIT plutôt que de fabriquer un dossier inutilisable.
     */
    if (!user.customerNumber) {
      return reply.code(409).send({
        error:
          "Ce dossier n'a pas de numéro client : la connexion par code est impossible tant qu'il " +
          "n'en a pas un. Attribuez-lui d'abord un numéro client.",
      });
    }

    /**
     * État lu AVANT l'écriture. Il ne décide rien — la route fait exactement la
     * même chose dans les deux cas — mais il commande ce qu'on DIT au titulaire
     * et au conseiller. « Vous allez enfin pouvoir vous connecter » sur un
     * dossier qui entrait très bien avec son ancien code serait aussi faux que
     * « votre code a été remplacé » sur un dossier qui n'en avait aucun.
     */
    const avaitDejaUnCode = user.loginCodeHash !== null;

    const codeProvisoire = engendrerCodeProvisoire(user);
    if (!codeProvisoire) {
      /* Inatteignable en pratique (voir la borne du tirage) : on échoue
         franchement plutôt que d'écrire un code trivial ou de boucler. Rien n'a
         été écrit, le titulaire est exactement dans l'état où il était. */
      return reply.code(500).send({
        error:
          "Impossible d'engendrer un code de connexion acceptable pour ce dossier. " +
          "Réessayez ; si le refus persiste, signalez-le à la maintenance.",
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        loginCodeHash: await hashPassword(codeProvisoire),
        loginCodeUpdatedAt: new Date(),
        /** « Ce code est encore celui d'un conseiller » — éteinte par auth.ts. */
        loginCodeSetByAdminAt: new Date(),
        // Chasse toutes les sessions ouvertes, y compris celle d'un éventuel
        // intrus — souvent l'hypothèse même qui motive l'appel du client. Dans
        // la MÊME écriture que la nouvelle empreinte : à la seconde où le code
        // change, aucun jeton émis avant ne vaut plus rien.
        tokenVersion: { increment: 1 },
      },
    });

    /* ═══════════════════════════════════════════════════════════════════════
       LEVÉE DE LA SUSPENSION DE CONNEXION — sans elle, ce filet ne dépanne pas.

       LE DÉFAUT, DÉJÀ MESURÉ SUR LA PORTE DU MOT DE PASSE, et qui se
       reproduirait ici à l'identique : le motif le plus fréquent d'appeler son
       conseiller est d'avoir DÉJÀ essayé. L'ardoise du numéro est donc pleine à
       la seconde précise où le conseiller pose le code. Sans levée, le
       titulaire se verrait refuser par 429, un quart d'heure durant, le code
       qu'on vient de lui dicter — et le conseiller, le voyant échouer, serait
       poussé à recommencer, ce qui TUE le code déjà dicté.

       CE QUI EST LEVÉ, ET POURQUOI C'EST SÛR. On n'efface l'ardoise d'une porte
       que lorsque le secret qu'elle protège vient d'être REMPLACÉ. C'est le cas,
       quelques lignes plus haut, par un code tiré au hasard par le serveur : ces
       essais ne protégeaient plus rien.
         · l'ardoise de routes/auth.ts, PARTAGÉE par les deux portes. Elle est
           saturée par des essais de code aussi bien que de mot de passe, et elle
           ferme la porte du CODE — celle que cette route vient précisément de
           rouvrir ;
         · les seaux « code-connexion » du plugin, indexés sur ce NUMÉRO. C'est
           la levée symétrique de celle que `password/reset` opère sur
           « connexion-client », et elle obéit à la même règle. Elle est
           INDISPENSABLE : le plafond du plugin (dix par quart d'heure et par
           numéro, toutes adresses confondues) est celui qui mord réellement sur
           la porte du code, l'ardoise partagée valant elle aussi dix ;
         · ⚠️ les seaux « clavier-connexion », AJOUTÉS APRÈS MESURE. Sans eux, la
           levée était incomplète et le piège subsistait entier, déplacé d'une
           requête en amont : la porte du code se franchit en DEUX appels, et
           sans disposition de clavier il n'y a pas de positions à envoyer.
           Mesuré avant correction — 15 claviers puis 429, pose du code (200,
           code affiché), clavier immédiat → 429 pendant encore quatorze
           minutes. Ce seau-là ne garde AUCUN secret (la route ne lit pas la
           base et répond en temps constant pour un numéro inventé) : sa levée
           ne desserre rien de ce qui borne les 10^6 combinaisons — c'est
           « code-connexion » qui les borne, et il n'est levé que parce que le
           code qu'il gardait vient d'être remplacé. Voir
           `effacerSeauxClavierConnexion` dans lib/authRateLimit.ts.

       CE QUI N'EST PAS LEVÉ :
         · les seaux « connexion-client ». Le MOT DE PASSE n'est pas remplacé
           ici : son plafond garde un secret vivant et doit rester entier ;
         · le seau `ip:`, qui appartient à une sortie internet partagée et non à
           ce titulaire (lib/authRateLimit.ts refuse par construction d'y toucher).

       Le geste n'est pas gratuit : il exige un administrateur authentifié et un
       motif écrit, il laisse une ligne d'audit, notifie le titulaire par deux
       canaux et part sur Telegram.
       ═══════════════════════════════════════════════════════════════════════ */
    effacerEchecsConnexionPourNumero(user.customerNumber);
    /**
     * Les DEUX seaux de la porte du code, additionnés — la soumission et le
     * clavier qui la précède. Un total et non deux compteurs : `suspensionLevee`
     * répond à une question binaire (« ce titulaire s'était-il heurté au
     * plafond avant d'appeler ? »), et les anciennes lignes d'audit portent déjà
     * un booléen — en faire un nombre rendrait la colonne illisible d'une année
     * sur l'autre.
     */
    const seauxEffaces =
      effacerSeauxConnexionCode(user.customerNumber) +
      effacerSeauxClavierConnexion(user.customerNumber);

    // Le motif, oui. Le code, JAMAIS : AuditLog se relit des mois plus tard,
    // s'exporte et se sauvegarde. Un secret qui y entre n'en sort plus.
    await logAdminAction(request.auth!.sub, "CLIENT_LOGIN_CODE_SET_BY_ADMIN", "User", user.id, {
      motif: reason,
      sessionsInvalidees: true,
      /** Trace de l'état au moment du geste : dépannage d'un code oublié, ou première pose ? */
      avaitDejaUnCode,
      /**
       * Combien de seaux de tentatives ont été levés. Utile à la relecture : une
       * valeur non nulle dit que le titulaire s'était bel et bien heurté à la
       * suspension avant d'appeler — donc que la pose était le bon geste, et non
       * une demande de complaisance.
       */
      suspensionLevee: seauxEffaces > 0,
    });

    await notify(
      user.id,
      "SECURITY",
      avaitDejaUnCode ? "Nouveau code de connexion attribué" : "Code de connexion attribué",
      "Un conseiller vient de vous attribuer un code de connexion à 6 chiffres et vous l'a " +
        "communiqué de vive voix : c'est avec lui, et avec votre numéro client, que vous vous " +
        "connectez désormais" +
        (avaitDejaUnCode ? " — votre code précédent ne fonctionne plus. " : ". ") +
        "Votre mot de passe reste demandé pour modifier votre adresse email, votre code de " +
        "connexion, votre code PIN et votre application d'authentification. Toutes vos sessions " +
        "ouvertes ont été fermées. Remplacez ce code provisoire depuis votre profil dès que " +
        "possible : le conseiller qui vous l'a dicté le connaît. Si vous n'êtes pas à l'origine " +
        "de cette demande, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );

    /**
     * Alerte par e-mail, NON attendue et SANS le code.
     *
     * Même raison que pour la réinitialisation du mot de passe, et elle vaut
     * davantage encore ici : la notification interne ne se lit qu'une fois
     * CONNECTÉ — or on pose un code précisément parce que le titulaire n'y
     * arrive plus. Si le geste n'est pas de lui, l'e-mail est le seul canal qui
     * l'atteigne avant que l'intrus ne soit entré. Il part à l'adresse
     * ENREGISTRÉE, la seule que le titulaire contrôle, et un courrier perdu ne
     * remet rien en cause : le code est déjà écrit.
     */
    alerterSecuriteParEmail(
      user.email,
      user.firstName,
      "Code de connexion attribué par un conseiller",
      { appareil: request.headers["user-agent"], adresseIp: request.ip }
    );

    notifierTelegram("securite", "Code de connexion attribué à un client", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      // Le code provisoire n'est PAS ici : Telegram est un canal tiers,
      // conservé par un serveur qui n'appartient pas à la banque.
      avaitDejaUnCode
        ? "Toutes les sessions du compte ont été fermées. Le titulaire se reconnecte avec le " +
          "NOUVEAU code à 6 chiffres qui lui a été dicté ; l'ancien ne vaut plus rien. Son " +
          "second facteur est inchangé."
        : "Toutes les sessions du compte ont été fermées. Ce dossier n'avait aucun code : il ne " +
          "pouvait plus se connecter du tout. Il entre désormais avec le code à 6 chiffres qui " +
          "lui a été dicté, puis son second facteur — inchangé.",
    ]);

    // Le secret ne doit ni être mis en cache par un intermédiaire, ni réapparaître
    // sur un retour arrière du navigateur du conseiller.
    reply.header("Cache-Control", "no-store");
    return reply.send({
      ok: true,
      /**
       * ⚠️ L'UNIQUE APPARITION DE CE SECRET DANS TOUT LE PRODUIT. Aucun GET ne le
       * relit, aucune table ne le porte en clair. S'il est perdu ici, il faut en
       * poser un autre — c'est le prix, et c'est le bon prix.
       */
      codeProvisoire,
      avaitDejaUnCode,
      message: avaitDejaUnCode
        ? "Nouveau code de connexion attribué et sessions fermées. Dictez-le au titulaire : " +
          "son code précédent ne fonctionne plus. Il entre avec son numéro client et ce code, " +
          "puis son application d'authentification, inchangée."
        : "Code de connexion attribué et sessions fermées. Ce client ne pouvait plus se " +
          "connecter du tout : dictez-lui ce code. Il entre avec son numéro client et ce code, " +
          "puis son application d'authentification, inchangée.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     REMISE À ZÉRO DU CODE DE CONNEXION — DÉSORMAIS REFUSÉE, TOUJOURS

     ⚠️ CETTE ROUTE EFFAÇAIT `loginCodeHash`. C'ÉTAIT UN FILET ; C'EST DEVENU UN
     PIÈGE, ET IL FALLAIT LE DÉSARMER DANS LE MÊME DÉPLOIEMENT.

     Ce qu'elle faisait, et pourquoi c'était juste : tant que l'écran de
     connexion offrait le mot de passe, effacer le code RENDAIT une porte. Le
     titulaire se reconnectait par mot de passe et reposait un code aussitôt.

     Ce que le même geste fait aujourd'hui : l'écran ne propose plus que le
     code. Effacer `loginCodeHash` fait donc passer le titulaire des lignes 3, 4,
     5 ou 6 du tableau ci-dessus aux lignes 1, 2, 7 ou 8 — AUCUNE PORTE —, et
     `password/reset` ne l'en sortirait pas : le mot de passe n'ouvre plus rien.
     Le conseiller croirait dépanner et mettrait son client dehors pour toujours,
     avec son argent dedans. C'est exactement l'inverse du service rendu.

     POURQUOI UN 409 ET PAS UNE SUPPRESSION DE LA ROUTE. Un 404 se lit comme une
     panne, et laisse le conseiller — ou un onglet resté ouvert sur l'ancienne
     page — sans explication ni marche à suivre. Ce refus, lui, NOMME le geste à
     poser : login-code/set, juste au-dessus, qui règle le cas du code oublié en
     en attribuant un nouveau.

     ELLE NE LIT MÊME PLUS LE DOSSIER. Le refus ne dépend d'aucun état : quel que
     soit le titulaire, effacer son code l'enfermerait. Une lecture en base ne
     ferait qu'ouvrir la porte à un futur « sauf si… » — c'est-à-dire à la
     réintroduction du piège. Rien n'est écrit, aucune session n'est fermée,
     aucune trace n'est posée : il ne s'est rien passé.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/login-code/reset", async (_request, reply) => {
    return reply.code(409).send({
      error:
        "Effacer le code de connexion mettrait ce client DEHORS : l'écran de connexion ne " +
        "propose plus que le code à six chiffres, et son mot de passe ne l'ouvre plus. " +
        "Pour dépanner un code oublié, attribuez-lui un NOUVEAU code provisoire " +
        "(« Attribuer un nouveau code de connexion ») : vous le lui dicterez, et il entrera avec.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     RÉINITIALISATION DU MOT DE PASSE — LE FILET QUI MANQUAIT

     ─────────────────────────────────────────────────────────────────────────
     LE TABLEAU DES ÉTATS D'UN TITULAIRE — il vit désormais au-dessus de
     login-code/set, et c'est LUI qui fait foi. Ne pas en tenir une seconde
     copie ici : les deux dériveraient, et celle qu'on relirait serait la
     mauvaise.

     CE QUI A CHANGÉ POUR CETTE ROUTE-CI, en une phrase : la colonne M ne décide
     plus qui entre. L'écran de connexion ne propose plus le mot de passe, donc
     rendre un mot de passe ne rend plus une PORTE — cela rend la PREUVE FORTE
     qu'exigent profile.ts (changer d'email, changer son mot de passe),
     security.ts (poser le PIN, enrôler une application, régénérer les codes de
     secours) et auth.ts (changer son propre code à six chiffres).

     Autrement dit : cette route ne fait plus SORTIR personne des lignes
     enfermées — c'est login-code/set qui le fait, et elle seule. Elle fait
     passer un titulaire de « dedans, dégradé » (lignes 5 et 6) à « dedans,
     complet » (lignes 3 et 4). C'est un service réel, ce n'est plus un
     sauvetage, et l'écran du conseiller doit le dire dans ces termes.

     ─────────────────────────────────────────────────────────────────────────
     ⚠️ UNE QUATRIÈME COLONNE QUE CE TABLEAU N'AVAIT PAS, ET QUI A COÛTÉ UN BUG

     S = la connexion de ce NUMÉRO est suspendue (ardoise de tentatives pleine).

     Elle ne figurait nulle part parce qu'elle n'est pas en base : c'est un
     compteur en mémoire, indexé sur le numéro client, tenu à deux endroits
     (routes/auth.ts prévient, lib/authRateLimit.ts plafonne). Elle ferme
     pourtant TOUTES les portes à la fois — mot de passe ET code — pendant un
     quart d'heure. Un titulaire en ligne 3 avec S actif n'entre pas davantage
     qu'un titulaire en ligne 7 ; la seule différence, décisive, est que S
     expire tout seul.

     Le piège tenait à l'ordre des choses, et il était mesurable : le titulaire
     appelle PARCE QU'il a déjà essayé, donc S est actif au moment précis où le
     conseiller réinitialise. La route rendait alors un mot de passe que le
     serveur refusait aussitôt — le conseiller le dictait pour rien, puis, le
     voyant échouer, recommençait, ce qui tuait le premier. Depuis, l'écriture
     du nouveau mot de passe LÈVE S sur la porte qu'elle vient de rouvrir (voir
     l'encadré au corps de la route), et la fiche du back-office AFFICHE S
     (`connexionSuspendue` dans le GET ci-dessus) pour que le conseiller ne
     confonde plus « mot de passe oublié » avec « trop de tentatives ».

     La règle à réappliquer : toute route qui rend une porte à un titulaire doit
     se demander si l'ardoise de cette porte tient encore le battant fermé.

     ─────────────────────────────────────────────────────────────────────────
     CE QUE CETTE ROUTE FAIT AU TABLEAU, ÉTAT PAR ÉTAT

       5 → 3     6 → 4     1 → 1   2 → 2   3 → 3   4 → 4   7 → 7   8 → 8

     Elle déplace M de ✗ vers ✓, jamais l'inverse. Elle ne touche ni C ni F : les
     deux autres colonnes sont, littéralement, absentes de son `update`. Donc :

       · elle ne peut PAS fabriquer une ligne enfermée ;
       · elle n'en fait plus SORTIR aucune non plus, depuis que M ne commande
         plus la connexion — les quatre flèches 7 → 7 et 8 → 8 le disent. Un
         titulaire sans code reste dehors même avec un mot de passe tout neuf :
         c'est login-code/set qu'il faut poser, et l'écran du conseiller le dit.

     Le test formulé comme un contrôle, celui à réappliquer à toute modification
     future de ce fichier : après l'écriture,
         loginCodeHash ≠ null   (le titulaire garde une porte)
     doit rester vrai. Ici il l'est trivialement — cette route ne touche PAS
     `loginCodeHash`, et le titulaire ressort avec exactement la porte qu'il
     avait en entrant.

     ─────────────────────────────────────────────────────────────────────────
     ⚠️ ELLE NE SUFFIT PLUS À SORTIR QUELQU'UN DES LIGNES ENFERMÉES

     C'était sa raison d'être première, et ce ne l'est plus : un titulaire sans
     code n'entre pas, quel que soit son mot de passe, puisque aucun écran ne
     présente plus de mot de passe. Le filet de sortie, désormais, est
     login-code/set — cette route-ci reste indispensable pour une autre raison,
     tout aussi concrète : sans elle, un titulaire en ligne 5 ou 6 ne pourrait
     jamais remplacer le code que son conseiller lui a dicté (auth.ts exige le
     mot de passe pour cela), ni changer son email, ni poser son PIN.

     LE PARCOURS COMPLET D'UN DÉPANNAGE, celui que la fiche recommande quand le
     titulaire ne connaît NI son code NI son mot de passe : poser un code
     (login-code/set) pour qu'il rentre, PUIS réinitialiser le mot de passe
     (cette route) pour qu'il reprenne la main sur ses réglages — les deux
     pendant le même appel, chacun avec son motif écrit.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI UN MOT DE PASSE PROVISOIRE, ET PAS UNE REMISE À ZÉRO

     Une remise à zéro « le client choisira à sa prochaine connexion » suppose un
     écran « définir un nouveau mot de passe » atteignable AVANT session, donc
     sans premier facteur — c'est-à-dire une NEUVIÈME ligne au tableau, et une
     porte neuve ouverte pour réparer une porte fermée. Le chemin existant, PUT
     /api/client/profile/password, exige `requireClient` ET le mot de passe
     actuel : par définition inutilisable pour qui l'a oublié.

     Le provisoire, lui, n'ajoute aucune porte : il remet `passwordHash` à une
     valeur que le titulaire connaît. Le tableau ci-dessus est inchangé, ligne
     pour ligne. C'est la raison décisive, et elle prime sur le confort.

     CE QUE CE CHOIX COÛTE, sans le minimiser : un secret transite par la voix du
     conseiller et s'affiche sur son écran ; il le connaît, il peut le noter.
     D'où les contreparties, toutes implémentées ci-dessous :
       · engendré côté serveur, jamais choisi ni influencé par le conseiller ;
       · rendu EXACTEMENT UNE FOIS, dans le corps de cette réponse. Jamais dans
         AuditLog.meta (le motif y va, le secret non), jamais dans un journal,
         jamais dans Telegram, jamais dans l'e-mail, jamais relisible par un
         second GET. La réponse porte `Cache-Control: no-store` ;
       · le titulaire NOTIFIÉ — c'est ce qui l'alerte si le geste n'est pas de
         lui — et invité à le changer ;
       · INCITATION à le changer, jamais BLOCAGE : un verrou « tant que vous
         n'avez pas changé » serait un neuvième état où l'on peut rester coincé.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI PAS DE 409 « RIEN À FAIRE », contrairement à ses deux sœurs

     `passwordHash` est NOT NULL : tout titulaire en a un. Il n'existe donc aucun
     état « rien à réinitialiser ». Le refus 409 des deux autres routes protège
     d'un `tokenVersion++` gratuit qui déconnecterait le titulaire sans le
     servir ; ici l'écriture rend toujours un service — un mot de passe que le
     titulaire va effectivement connaître.

     ─────────────────────────────────────────────────────────────────────────
     CE QU'ELLE NE TOUCHE PAS, ET C'EST VOULU

     Le SECOND FACTEUR reste exigé à la connexion. Le CODE à six chiffres n'est
     pas touché non plus, et c'est ce qui rend cette route inoffensive : un
     client en ligne 3, 4, 5 ou 6 continue d'entrer avec son code, exactement
     comme avant, et un client en ligne 1, 2, 7 ou 8 reste dehors — ce mot de
     passe ne lui rend aucune porte. L'écran du conseiller le dit en toutes
     lettres, dans les deux sens. Ni le PIN, ni les comptes, ni la moindre
     écriture comptable.

     EFFET DE BORD ASSUMÉ : `tokenVersion++` tue aussi les jetons d'enrôlement en
     vol (15 min) et les défis 2FA en cours. Un client en train de s'enrôler au
     moment du geste devra reprendre sa connexion — avec son CODE, comme
     d'habitude. Le conseiller doit le savoir avant de raccrocher : c'est écrit
     dans le message de retour.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/password/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    /**
     * LE TITULAIRE PEUT-IL ENTRER ? Une seule colonne y répond depuis que
     * l'écran de connexion ne propose plus que le code : la présence d'un code.
     *
     * Elle ne décide rien ici — la route fait exactement la même chose dans les
     * deux cas — mais elle commande ce qu'on DIT au titulaire et au conseiller,
     * et l'enjeu a changé de nature. Avant, le risque était de promettre le
     * retour d'une connexion par mot de passe à quelqu'un qui a un code. Il est
     * aujourd'hui bien plus grave : laisser croire à un conseiller qu'il vient
     * de faire rentrer un titulaire SANS CODE. Ce mot de passe ne le fait pas
     * rentrer, et personne ne s'en apercevrait avant qu'il n'ait raccroché.
     */
    const sansCode = user.loginCodeHash === null;

    const motDePasseProvisoire = engendrerMotDePasseProvisoire();

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(motDePasseProvisoire),
        passwordResetByAdminAt: new Date(),
        // Chasse toutes les sessions ouvertes, y compris celle d'un éventuel
        // intrus — souvent l'hypothèse même qui motive l'appel du client. Dans
        // la MÊME écriture que le nouveau hachage : à la seconde où le mot de
        // passe change, aucun jeton émis avant ne vaut plus rien.
        tokenVersion: { increment: 1 },
      },
    });

    /* ═══════════════════════════════════════════════════════════════════════
       LEVÉE DE LA SUSPENSION DE CONNEXION — sans elle, cette route ENFERME.

       LE DÉFAUT, MESURÉ AVANT CORRECTION. Le motif le plus fréquent d'appeler
       son conseiller est d'avoir DÉJÀ essayé plusieurs fois. Six mots de passe
       erronés suffisaient (« 1:401 2:401 3:401 4:401 5:401 6:429 ») : la
       réinitialisation répondait 200 avec un mot de passe provisoire, et la
       connexion présentant CE MOT DE PASSE EXACT rendait 429, retryAfter 898.
       Le titulaire se voyait refuser, un quart d'heure durant, le secret que son
       conseiller venait de lui dicter — et le conseiller, voyant échouer ce
       qu'il venait de donner, était poussé vers le seul geste que la fiche
       déclare dangereux : recommencer, ce qui TUE le mot de passe déjà dicté.

       CE QUI EST LEVÉ, ET CE QUI NE L'EST PAS.
         · levé : l'ardoise de routes/auth.ts (partagée par les deux portes) et
           les seaux « connexion-client » du plugin indexés sur ce NUMÉRO ;
         · PAS levé : les seaux « code-connexion » du plugin. Le code à six
           chiffres n'est pas remplacé ici — son plafond garde donc un secret
           VIVANT et doit rester entier. Voir lib/authRateLimit.ts, qui refuse
           par construction de toucher à cette règle.
         · PAS levé non plus : le seau `ip:`, qui appartient à une sortie
           internet partagée et non à ce titulaire.

       POURQUOI C'EST SÛR. On n'efface l'ardoise d'une porte que lorsque le
       secret qu'elle protège vient d'être REMPLACÉ — c'est le cas, une ligne
       plus haut, par un mot de passe tiré au hasard par le serveur. Ces essais
       ne protégeaient donc plus rien. Et le geste n'est pas gratuit : il exige
       un administrateur authentifié et un motif écrit, il laisse une ligne
       d'audit, notifie le titulaire et part sur Telegram.

       ⚠️ INCONDITIONNEL, y compris quand un code à six chiffres existe
       (`sansCode === false`), et le motif a changé depuis que la porte du mot de
       passe a quitté l'écran. Ce n'est plus la connexion par mot de passe qu'on
       débloque — elle n'existe plus. C'est l'ARDOISE PARTAGÉE de routes/auth.ts,
       qui ferme les DEUX portes à la fois : le titulaire l'a saturée avec ses
       essais, et le parcours que la fiche recommande — « posez le code, puis
       réinitialisez le mot de passe pendant le même appel » — se heurterait à
       elle si l'un des deux gestes ne la levait pas. Les deux la lèvent, ce qui
       rend l'ordre des clics indifférent : c'est exactement la propriété qu'on
       veut d'un dépannage fait au téléphone.
       (login-code/set, lui, lève EN PLUS les seaux « code-connexion » — le seul
       plafond qui garde encore un secret vivant, celui qu'il vient de remplacer.)
       ═══════════════════════════════════════════════════════════════════════ */
    let seauxEffaces = 0;
    if (user.customerNumber) {
      effacerEchecsConnexionPourNumero(user.customerNumber);
      seauxEffaces = effacerSeauxConnexionMotDePasse(user.customerNumber);
    }

    // Le motif, oui. Le mot de passe, JAMAIS : AuditLog se relit des mois plus
    // tard, s'exporte et se sauvegarde. Un secret qui y entre n'en sort plus.
    await logAdminAction(request.auth!.sub, "CLIENT_PASSWORD_RESET", "User", user.id, {
      motif: reason,
      sessionsInvalidees: true,
      /** Trace de l'état au moment du geste : ce titulaire avait-il une porte ? */
      sansCode,
      /**
       * Combien de seaux de tentatives ont été levés. Utile à la relecture : une
       * valeur non nulle dit que le titulaire s'était bel et bien heurté à la
       * suspension avant d'appeler — donc que la réinitialisation était le bon
       * geste, et non une demande de complaisance.
       */
      suspensionLevee: seauxEffaces > 0,
    });

    await notify(
      user.id,
      "SECURITY",
      "Mot de passe réinitialisé par votre conseiller",
      (sansCode
        ? "Un conseiller vient de réinitialiser le mot de passe de votre espace et vous l'a " +
          "communiqué de vive voix. ⚠️ Il ne vous CONNECTE pas : on se connecte à votre espace " +
          "avec son numéro client et son CODE à 6 chiffres, et aucun code n'est encore posé sur " +
          "votre dossier. Demandez à votre conseiller de vous en attribuer un. Ce mot de passe, " +
          "lui, vous servira à modifier votre adresse email, votre code de connexion, votre code " +
          "PIN et votre application d'authentification. "
        : "Un conseiller vient de réinitialiser le mot de passe de votre espace et vous l'a " +
          "communiqué de vive voix. Vous continuez à vous connecter avec votre CODE à 6 chiffres, " +
          "cela ne change pas : ce mot de passe vous sert à modifier votre adresse email, votre " +
          "code de connexion, votre code PIN et votre application d'authentification. ") +
        "Votre application d'authentification reste demandée à chaque connexion. Toutes vos " +
        "sessions ouvertes ont été fermées. Changez ce mot de passe provisoire depuis votre " +
        "profil dès que possible : le conseiller qui vous l'a dicté le connaît. Si vous n'êtes " +
        "pas à l'origine de cette demande, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );

    /**
     * Alerte par e-mail, NON attendue et sans le mot de passe.
     *
     * Les deux routes sœurs s'en passent ; celle-ci ne le peut pas. La
     * notification interne ne se lit qu'une fois CONNECTÉ — or on réinitialise
     * précisément parce que le titulaire n'y arrive plus. Si le geste n'est pas
     * de lui, l'e-mail est le seul canal qui l'atteigne avant que l'intrus ne
     * soit entré. Il part à l'adresse ENREGISTRÉE, la seule que le titulaire
     * contrôle, et un courrier perdu ne remet rien en cause : le mot de passe
     * est déjà changé.
     */
    alerterSecuriteParEmail(
      user.email,
      user.firstName,
      "Réinitialisation du mot de passe par un conseiller",
      { appareil: request.headers["user-agent"], adresseIp: request.ip }
    );

    notifierTelegram("securite", "Mot de passe client réinitialisé", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      // Le mot de passe provisoire n'est PAS ici : Telegram est un canal tiers,
      // conservé par un serveur qui n'appartient pas à la banque.
      sansCode
        ? "Toutes les sessions du compte ont été fermées. ⚠️ Ce dossier n'a AUCUN code de " +
          "connexion : ce mot de passe ne le fait pas rentrer. Il faut lui attribuer un code " +
          "(fiche client → « Code de connexion »)."
        : "Toutes les sessions du compte ont été fermées. Le titulaire continue de se connecter " +
          "avec son code à 6 chiffres : le mot de passe ne rouvre PAS la connexion, il lui rend " +
          "seulement la main sur son email et ses réglages de sécurité.",
    ]);

    // Le secret ne doit ni être mis en cache par un intermédiaire, ni réapparaître
    // sur un retour arrière du navigateur du conseiller.
    reply.header("Cache-Control", "no-store");
    return reply.send({
      ok: true,
      /**
       * ⚠️ L'UNIQUE APPARITION DE CE SECRET DANS TOUT LE PRODUIT. Aucun GET ne le
       * relit, aucune table ne le porte en clair. S'il est perdu ici, il faut
       * refaire une réinitialisation — c'est le prix, et c'est le bon prix.
       */
      motDePasseProvisoire,
      sansCode,
      message: sansCode
        ? "Mot de passe réinitialisé et sessions fermées. ⚠️ ATTENTION : ce mot de passe NE " +
          "CONNECTE PAS ce client — il n'a aucun code à 6 chiffres, et c'est le code qui ouvre " +
          "la connexion. Attribuez-lui un code de connexion pendant le même appel, sans quoi il " +
          "restera dehors. Ce mot de passe lui servira ensuite de preuve pour modifier son " +
          "email, son code de connexion, son code PIN et son application d'authentification."
        : "Mot de passe réinitialisé et sessions fermées. Le titulaire continue de se connecter " +
          "avec son code à 6 chiffres : ce mot de passe ne rouvre pas la connexion. Il lui rend " +
          "la possibilité de modifier son email, son code de connexion, son code PIN et son " +
          "application d'authentification.",
    });
  });

  /**
   * Réarmement. Le client repassera par l'enrôlement forcé à sa prochaine
   * connexion : il n'y a jamais, à aucun instant, de compte joignable au seul
   * mot de passe.
   */
  app.post("/api/admin/users/:id/security/2fa/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.totpEnabledAt === null && user.totpSecretEncrypted === null) {
      // Rien à réarmer : ce compte n'a ni application enrôlée, ni enrôlement en
      // cours. On refuse plutôt que d'incrémenter tokenVersion pour rien — cela
      // déconnecterait le titulaire sans lui rendre le moindre service.
      return reply.code(409).send({
        error:
          "Ce compte n'a ni application d'authentification enrôlée, ni enrôlement en cours. " +
          "Il n'y a rien à réinitialiser : le client posera son second facteur lui-même à sa " +
          "prochaine connexion.",
      });
    }

    const avaitDeuxFacteurs = user.totpEnabledAt !== null;
    /* ═══════════════════════════════════════════════════════════════════════
       CE COMPTE EST-IL DISPENSÉ ? Le réarmement ne le regarde pas — il ne
       touche PAS `totpExemptedAt`, et c'est volontaire : retirer une dispense
       est une décision distincte, qui a sa propre route, son propre motif et sa
       propre notification (2fa/require ci-dessous). Mais il change tout ce
       qu'on DIT : sur un dossier dispensé, la phrase historique « le client
       ré-enrôlera à sa prochaine connexion, c'est obligatoire » est FAUSSE — il
       se reconnectera avec un seul secret, sans rien enrôler du tout.

       Ce cas n'est pas théorique : un titulaire dispensé qui commence à réarmer
       son application depuis son profil, puis abandonne, laisse un secret
       provisoire — donc `enrolementEnCours`, donc ce bouton actif.
       ═══════════════════════════════════════════════════════════════════════ */
    const dispense = user.totpExemptedAt !== null;

    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEncrypted: null,
        totpEnabledAt: null,
        totpBackupCodesHashed: null,
        // Chasse TOUTES les sessions ouvertes sur ce compte, y compris celle
        // d'un éventuel intrus : c'est la moitié utile de l'opération.
        tokenVersion: { increment: 1 },
      },
    });

    await logAdminAction(request.auth!.sub, "CLIENT_2FA_RESET", "User", user.id, {
      motif: reason,
      avaitDeuxFacteurs,
      /** État au moment du geste : la dispense n'est ni posée ni retirée ici. */
      dispense,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Double authentification réinitialisée",
      "Un conseiller vient de réinitialiser la double authentification de votre compte. Toutes " +
        "vos sessions ouvertes ont été fermées. " +
        (dispense
          ? "Votre banque vous ayant dispensé de la double authentification, vous vous " +
            "reconnectez normalement, sans application d'authentification. Vous pouvez l'activer " +
            "vous-même à tout moment depuis votre profil — c'est vivement conseillé. "
          : "À votre prochaine connexion, vous serez invité à enrôler de nouveau une " +
            "application d'authentification et à noter de nouveaux codes de secours — c'est " +
            "obligatoire pour accéder à votre espace. ") +
        "Si vous n'êtes pas à l'origine de cette demande, contactez immédiatement votre conseiller.",
      "/app/profile.html"
    );

    notifierTelegram("securite", "Double authentification réinitialisée", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      dispense
        ? "Toutes les sessions du compte ont été fermées. ⚠️ Ce compte reste DISPENSÉ de double " +
          "authentification : le client se reconnecte avec un seul secret. Pour lui rendre " +
          "l'obligation, il faut retirer la dispense."
        : "Toutes les sessions du compte ont été fermées. Le client devra ré-enrôler une " +
          "application d'authentification à sa prochaine connexion.",
    ]);

    return reply.send({
      ok: true,
      message: dispense
        ? "Enrôlement effacé et sessions fermées. ⚠️ Ce compte reste DISPENSÉ de double " +
          "authentification : le client se reconnectera avec son seul mot de passe (ou son code " +
          "à 6 chiffres). Pour lui rendre l'obligation, retirez la dispense."
        : "Double authentification réinitialisée et sessions fermées. À sa prochaine connexion, " +
          "le client enrôlera une nouvelle application d'authentification avant d'accéder à son " +
          "espace.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     DISPENSER UN CLIENT DE LA DOUBLE AUTHENTIFICATION

     ─────────────────────────────────────────────────────────────────────────
     CE QUE CE BOUTON FAIT VRAIMENT — dit sans emballage

     Il retire à un dossier la seconde preuve exigée à la connexion. Après lui,
     ce compte n'est plus protégé que par UN secret : un mot de passe, ou six
     chiffres — un million de combinaisons. Le code à six chiffres n'avait été
     accepté que parce que le second facteur tenait derrière ; ce geste enlève
     ce qui tenait derrière. Ce n'est pas un réglage de confort, c'est un
     affaiblissement, et il doit se lire comme tel dans le journal.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI IL EST NÉANMOINS DÉFENDABLE DANS CE PRODUIT

     Non pas parce qu'il est pratique — parce que trois propriétés de cette
     banque bornent ce que peut faire quelqu'un qui entrerait avec ce seul
     secret :
       1. AUCUN EURO NE BOUGE SANS VALIDATION MANUELLE d'un administrateur. Le
          client DEMANDE un virement, la banque le DÉCIDE. Une session volée ne
          déplace pas d'argent toute seule ;
       2. UN BÉNÉFICIAIRE NOUVELLEMENT AJOUTÉ EST GELÉ 24 H, le temps qu'un
          humain le voie passer et que le titulaire lise sa notification ;
       3. LE PLAFOND DE TENTATIVES EST POSÉ PAR COMPTE, pas par adresse IP
          (lib/authRateLimit.ts : 5 essais puis 429, quelle que soit la sortie
          internet), et chaque fenêtre saturée NOTIFIE le titulaire.
     Le jour où l'un de ces trois piliers tombe, cette route doit tomber avec
     lui. Elle n'a AUCUNEMENT le droit de relâcher le troisième au passage :
     c'est pourquoi elle n'appelle ni `effacerEchecsConnexionPourNumero` ni
     `effacerSeauxConnexionMotDePasse`. La règle du produit est explicite (voir
     lib/authRateLimit.ts) : on n'efface l'ardoise d'une porte que lorsque le
     secret qu'elle protège vient d'être REMPLACÉ. Ici aucun premier facteur
     n'est touché — il n'y a donc rien à lever, et le plafond qui borne le
     parcours du million de combinaisons reste entier.

     ─────────────────────────────────────────────────────────────────────────
     LES TROIS EXIGENCES, ET LEUR MISE EN ŒUVRE

       · MOTIF ÉCRIT obligatoire — `resetSchema`, comme les trois filets voisins ;
       · TRACE + TITULAIRE NOTIFIÉ. La notification interne ne se lit qu'une fois
         CONNECTÉ ; si le geste n'est pas de lui, elle arrive trop tard. D'où
         l'ALERTE PAR E-MAIL, à l'adresse enregistrée — le seul canal qui
         l'atteigne avant qu'un intrus ne soit entré. C'est la même raison que
         pour password/reset, et elle vaut au moins autant ici : dispenser
         quelqu'un du second facteur sans le lui dire serait le pire des
         silences ;
       · RÉVERSIBLE des deux côtés : le titulaire réarme lui-même depuis son
         profil (routes/security.ts, /totp/setup puis /totp/enable, qui éteint
         la dispense dans la même écriture) ; l'administration la retire par
         2fa/require ci-dessous.

     ─────────────────────────────────────────────────────────────────────────
     LES ÉTATS, ET POURQUOI AUCUN N'ENFERME PERSONNE

     Le second facteur a TROIS valeurs, pas deux, et c'est le piège de ce
     chantier :

       ┌──────────────┬────────────────┬──────────────────────┬───────────────┐
       │ F            │ totpEnabledAt  │ totpSecretEncrypted  │ À la connexion│
       ├──────────────┼────────────────┼──────────────────────┼───────────────┤
       │ actif        │ non null       │ non null             │ défi 2FA      │
       │ EN COURS     │ null           │ NON NULL             │ enrôl. forcé  │
       │ absent       │ null           │ null                 │ enrôl. forcé  │
       └──────────────┴────────────────┴──────────────────────┴───────────────┘

     CETTE ROUTE ÉCRASE LES TROIS D'UN COUP, et c'est ce qui traite le cas
     piégeux — l'enrôlement EN COURS — au lieu de l'ignorer :

       · elle efface `totpSecretEncrypted`. Un secret provisoire ne protège
         rien (aucune porte ne l'interroge) mais il ferait afficher « activation
         commencée » sur un dossier dispensé, aux DEUX écrans. Le titulaire
         pris au milieu de son enrôlement ne reste donc pas entre deux états :
         il n'en a plus qu'un, propre, et il peut recommencer quand il voudra ;
       · elle efface `totpEnabledAt` et `totpBackupCodesHashed` : c'est la
         DÉSACTIVATION proprement dite, pour le client qui ne veut pas
         d'application. Sans elle, dispenser un compte actif n'aurait rien fait
         (la connexion lit `totpEnabledAt` d'abord) et le bouton aurait menti ;
       · elle pose `totpExemptedAt`, la seule chose qui empêche l'enrôlement
         forcé de repartir à la connexion suivante.

     Après elle, le titulaire entre par son mot de passe OU son code — jamais
     rien de moins, jamais rien de plus. La règle inviolable du produit tient :
     à aucun instant ce compte n'a zéro porte ouverte. Le tableau des états de
     password/reset (M/C/F) est inchangé, ligne pour ligne : cette route ne
     déplace ni M ni C.

     EFFET DE BORD ASSUMÉ, et il est utile : `tokenVersion++` ferme toutes les
     sessions — y compris celle d'un éventuel intrus, souvent l'hypothèse même
     qui motive l'appel — ainsi que les jetons d'enrôlement en vol (15 min) et
     les défis 2FA en cours. Le titulaire surpris au milieu de son enrôlement
     verra « votre session d'activation a expiré, reprenez la connexion » : il
     reprend, et cette fois il entre directement. C'est la sortie propre du cas
     piégeux, pas un blocage.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/2fa/exempt", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.totpExemptedAt !== null) {
      // Déjà dispensé : on refuse plutôt que d'incrémenter tokenVersion pour
      // rien — cela déconnecterait le titulaire sans lui rendre le moindre
      // service, et effacerait un enrôlement qu'il vient peut-être de commencer.
      return reply.code(409).send({
        error:
          "Ce client est déjà dispensé de double authentification depuis le " +
          new Date(user.totpExemptedAt).toLocaleString("fr-FR") +
          ". Il n'y a rien à changer.",
      });
    }

    const avaitDeuxFacteurs = user.totpEnabledAt !== null;
    const enrolementEnCours = !avaitDeuxFacteurs && user.totpSecretEncrypted !== null;

    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpExemptedAt: new Date(),
        // Les trois colonnes du second facteur, ensemble : voir l'encadré.
        totpEnabledAt: null,
        totpSecretEncrypted: null,
        totpBackupCodesHashed: null,
        tokenVersion: { increment: 1 },
      },
    });

    /* ⚠️ AUCUNE ARDOISE DE TENTATIVES N'EST LEVÉE ICI, et c'est un choix, pas
       un oubli : cette route ne remplace aucun secret de premier facteur. Le
       plafond par compte est désormais la SEULE chose qui borne le parcours du
       million de combinaisons d'un code à six chiffres — l'affaiblir dans le
       même geste qui retire le second facteur reviendrait à ouvrir deux portes
       en croyant n'en ouvrir qu'une. */

    await logAdminAction(request.auth!.sub, "CLIENT_2FA_EXEMPTED", "User", user.id, {
      motif: reason,
      avaitDeuxFacteurs,
      enrolementEnCours,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Double authentification désactivée sur votre compte",
      "Un conseiller vient de vous dispenser de la double authentification, à votre demande. " +
        (user.loginCodeHash
          ? "Vous vous connectez désormais avec votre seul code à 6 chiffres"
          : "Vous vous connecterez avec votre seul code à 6 chiffres — dès qu'un code aura été " +
            "posé sur votre dossier ; demandez-le à votre conseiller, c'est lui qui l'attribue") +
        " : aucune application d'authentification ne vous sera plus demandée. Toutes vos " +
        "sessions ouvertes ont été fermées. Votre compte est de ce fait MOINS protégé — vous " +
        "pouvez réactiver la double authentification vous-même, à tout moment, depuis votre " +
        "profil. Si vous n'êtes pas à l'origine de cette demande, contactez immédiatement votre " +
        "conseiller : quelqu'un cherche peut-être à entrer sur votre compte.",
      "/app/profile.html"
    );

    /**
     * ALERTE PAR E-MAIL — indispensable ici, exactement comme pour la
     * réinitialisation du mot de passe. La notification ci-dessus ne se lit
     * qu'une fois connecté ; l'e-mail part à l'adresse ENREGISTRÉE, la seule
     * que le titulaire contrôle, et c'est le seul canal qui puisse l'avertir
     * AVANT qu'un intrus n'utilise la protection qu'on vient de retirer.
     * Non attendu : un courrier perdu ne remet rien en cause, la dispense est
     * déjà écrite.
     */
    alerterSecuriteParEmail(
      user.email,
      user.firstName,
      "Double authentification désactivée par un conseiller",
      { appareil: request.headers["user-agent"], adresseIp: request.ip }
    );

    notifierTelegram("securite", "Double authentification DÉSACTIVÉE pour un client", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Ce compte se connecte désormais avec un SEUL secret. Les virements restent soumis à " +
        "validation manuelle et les nouveaux bénéficiaires au gel de 24 h.",
    ]);

    return reply.send({
      ok: true,
      message:
        "Double authentification désactivée et sessions fermées. " +
        (user.loginCodeHash
          ? "Le client se connecte désormais avec son seul code à 6 chiffres."
          : "⚠️ Ce client n'a AUCUN code de connexion : il ne peut pas se connecter du tout, " +
            "avec ou sans double authentification. Attribuez-lui un code de connexion.") +
        " Il en est notifié, et peut la réactiver lui-même depuis son profil.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     RETIRER LA DISPENSE — remettre l'obligation

     La moitié indispensable de la route précédente : sans elle, la dispense
     serait un aller simple, et « réversible » ne serait qu'un mot. Elle sert
     aussi de bouton d'urgence — un dossier dispensé qu'on soupçonne d'être
     visé se remet sous double authentification en un geste.

     CE QU'ELLE FAIT : elle remet `totpExemptedAt` à null et ferme les sessions.
     Elle ne touche NI au mot de passe, NI au code à six chiffres, NI au PIN, NI
     aux comptes — et elle n'enrôle rien : à sa connexion suivante, le titulaire
     retombe sur l'ENRÔLEMENT FORCÉ (routes/auth.ts), c'est-à-dire le parcours
     normal de tout client sans second facteur.

     AUCUN ÉTAT MORT, vérifié état par état :
       · dispensé sans second facteur (le cas normal) → enrôlement forcé à la
         connexion suivante. Il entre avec son premier facteur, pose son
         application, obtient sa session. Aucune porte fermée ;
       · dispensé avec un enrôlement commencé → idem, le secret provisoire est
         simplement écrasé par /enroll/start ;
       · dispensé ET second facteur actif → n'existe pas : l'activation éteint
         la dispense (routes/security.ts). Si l'invariant venait à casser, cette
         route resterait sans danger : elle rendrait un compte protégé par son
         application, ce qui est le contraire d'un enfermement.

     CE QU'IL FAUT DIRE AU CONSEILLER AVANT QU'IL RACCROCHE : le titulaire devra
     installer une application d'authentification à sa prochaine connexion. Un
     client qui n'en a pas — c'est souvent la raison de sa dispense — se
     retrouvera devant un écran qu'il ne peut pas franchir seul. Ce n'est pas un
     enfermement (il rappelle, on le dispense de nouveau), mais c'est une
     matinée perdue si personne ne l'a prévenu.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/2fa/require", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.totpExemptedAt === null) {
      // Rien à retirer : ce compte est déjà soumis à l'obligation. On refuse
      // plutôt que de fermer ses sessions pour rien.
      return reply.code(409).send({
        error:
          "Ce client n'est pas dispensé de double authentification : elle lui est déjà exigée à " +
          "chaque connexion. Il n'y a rien à retirer.",
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        totpExemptedAt: null,
        // Sinon la session ouverte du titulaire continuerait de vivre sans
        // second facteur jusqu'à son expiration : l'obligation ne reprendrait
        // qu'un jour plus tard, et le bouton d'urgence n'urgerait rien.
        tokenVersion: { increment: 1 },
      },
    });

    await logAdminAction(request.auth!.sub, "CLIENT_2FA_EXEMPTION_REVOKED", "User", user.id, {
      motif: reason,
      dispenseeDepuis: user.totpExemptedAt,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Double authentification de nouveau exigée",
      "La dispense de double authentification dont bénéficiait votre compte vient d'être " +
        "retirée par un conseiller. Toutes vos sessions ouvertes ont été fermées. À votre " +
        "prochaine connexion, vous devrez enrôler une application d'authentification " +
        "(Google Authenticator, Authy, FreeOTP…) et noter vos codes de secours avant " +
        "d'accéder à votre espace. Si vous n'êtes pas à l'origine de cette demande, contactez " +
        "votre conseiller.",
      "/app/profile.html"
    );

    notifierTelegram("securite", "Dispense de double authentification retirée", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Le client repassera par l'enrôlement obligatoire à sa prochaine connexion.",
    ]);

    return reply.send({
      ok: true,
      message:
        "Dispense retirée et sessions fermées. À sa prochaine connexion, le client devra " +
        "enrôler une application d'authentification avant d'accéder à son espace : prévenez-le " +
        "s'il n'en a pas encore installé une.",
    });
  });
}
