import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, hashPassword } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { notify } from "../lib/notifications.js";
import { notifierTelegram, nomAdmin } from "../lib/telegram.js";
import { alerterSecuriteParEmail } from "../lib/mailer.js";
import { NOMBRE_CODES_SECOURS, compterCodesSecoursRestants } from "../lib/totp.js";
import {
  attenteConnexionPourNumero,
  effacerEchecsConnexionPourNumero,
} from "./auth.js";
import {
  attenteConnexionDuNumero,
  delaiLisible,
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

export async function adminSecurityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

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
      },
      /**
       * ÉTAT RÉEL DU MOT DE PASSE — la question que le client nous a posée :
       * « ce n'est plus possible d'entrer ce mot de passe ».
       *
       * `porteDeConnexion` est LA MÊME EXPRESSION que routes/auth.ts, à la
       * lettre : `porteMotDePasseOuverte = !user?.loginCodeHash`. Elle est
       * calculée ICI, et surtout PAS dans le navigateur à partir de
       * `codeDeConnexion.defini`. Ce serait pourtant équivalent aujourd'hui —
       * mais ce serait une DEUXIÈME copie de la règle qui décide qui entre dans
       * cette banque, dans un fichier qu'on ne pense jamais à relire quand on
       * touche à la connexion. Le jour où auth.ts nuance cette expression, la
       * fiche du conseiller doit suivre toute seule.
       *
       * Il n'y a RIEN à activer ni à désactiver ici : cet état est une
       * CONSÉQUENCE de la présence d'un code, jamais un réglage. Un interrupteur
       * « désactiver le mot de passe » n'aurait aucun état d'arrivée sûr — sur un
       * client sans code il l'enfermerait dehors, sur un client avec code il ne
       * ferait rien de plus que ce que auth.ts fait déjà seul.
       */
      motDePasse: {
        porteDeConnexion: user.loginCodeHash === null,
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
     REMISE À ZÉRO DU CODE DE CONNEXION — le filet du client qui l'a oublié

     Dès qu'un client a posé son code, le mot de passe cesse d'être une porte de
     connexion (routes/auth.ts). Un code oublié laisserait donc le titulaire
     entièrement dehors : il ne peut pas se connecter pour en changer, et aucun
     SMTP n'est branché sur cette banque pour le lui réinitialiser. Sans cette
     route, la seule issue serait un UPDATE SQL en production — sans trace, sans
     motif, sans notification.

     CE QU'ELLE FAIT : elle efface le code et INCRÉMENTE tokenVersion. Le client
     repasse alors par son MOT DE PASSE (redevenu la porte, puisque
     `loginCodeHash` est de nouveau null), puis rechoisit un code à l'écran
     prévu. Elle ne touche NI au mot de passe, NI au second facteur, NI au PIN,
     NI aux comptes — et elle ne rend le compte joignable qu'au mot de passe ET
     au second facteur, qui reste obligatoire.

     LE MOTIF EST OBLIGATOIRE, pour la même raison que la réinitialisation du
     second facteur : retirer un moyen d'authentification à quelqu'un est
     littéralement la marche à suivre d'une prise de contrôle réussie. La trace
     doit être relisible des mois plus tard.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/login-code/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.loginCodeHash === null) {
      // Rien à effacer : ce client se connecte déjà avec son mot de passe. On
      // refuse plutôt que d'incrémenter tokenVersion pour rien — cela
      // déconnecterait le titulaire sans lui rendre le moindre service.
      return reply.code(409).send({
        error:
          "Ce client n'a pas de code de connexion : il se connecte déjà avec son mot de passe. " +
          "Il n'y a rien à réinitialiser.",
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        loginCodeHash: null,
        loginCodeUpdatedAt: null,
        // Chasse toutes les sessions ouvertes, y compris celle d'un éventuel
        // intrus : c'est souvent l'hypothèse même qui motive l'appel du client.
        tokenVersion: { increment: 1 },
      },
    });

    /* ═══════════════════════════════════════════════════════════════════════
       LEVÉE DE LA SUSPENSION — le même défaut que sur la route du mot de passe,
       sous une forme moins visible mais tout aussi coûteuse.

       MESURÉ. Le titulaire s'acharne sur le code qu'il a oublié — dix essais,
       puis le plafond : « 1:401 … 10:401 11:429/plugin ». Il appelle, le
       conseiller réinitialise le code, et le titulaire retente avec son MOT DE
       PASSE, qu'il connaît parfaitement : « 429/auth.ts, retryAfter 829 ». Ce
       n'est pas un enfermement — la fenêtre expire seule en un quart d'heure —
       mais c'est un piège dont le conseiller ne peut pas sortir par le
       raisonnement : il voit le mot de passe échouer juste après SON geste, en
       conclut que le titulaire ne le connaît pas non plus, et réinitialise AUSSI
       le mot de passe. Un secret de plus dicté par téléphone, pour rien.

       LA CAUSE. L'ardoise de routes/auth.ts est PARTAGÉE par les deux portes
       (« un seau propre au code aurait offert 10 essais mot de passe PLUS 10
       essais code »). Saturée par des essais de CODE, elle ferme donc aussi la
       porte du MOT DE PASSE — celle-là même que cette route vient de rouvrir en
       effaçant `loginCodeHash`.

       CE QUI EST LEVÉ, ET RIEN DE PLUS : l'ardoise partagée de routes/auth.ts.
       Le secret qui l'a remplie — le code à six chiffres — vient d'être détruit
       par l'`update` ci-dessus ; elle ne garde donc plus rien.

       CE QUI N'EST PAS LEVÉ : les seaux « connexion-client » du plugin. Le MOT
       DE PASSE, lui, n'est pas remplacé par cette route : son plafond doit
       rester entier. Et il reste effectivement contraignant — cinq essais par
       quart d'heure et par numéro, toutes adresses confondues, contre dix pour
       l'ardoise partagée. Autrement dit : ce que cette ligne efface n'était, sur
       la porte du mot de passe, jamais le plafond qui la gardait.
       ═══════════════════════════════════════════════════════════════════════ */
    if (user.customerNumber) effacerEchecsConnexionPourNumero(user.customerNumber);

    await logAdminAction(request.auth!.sub, "CLIENT_LOGIN_CODE_RESET", "User", user.id, {
      motif: reason,
      sessionsInvalidees: true,
    });

    await notify(
      user.id,
      "SECURITY",
      "Code de connexion réinitialisé",
      "Un conseiller vient de réinitialiser votre code de connexion à 6 chiffres. Toutes vos " +
        "sessions ouvertes ont été fermées. Reconnectez-vous avec votre MOT DE PASSE : il " +
        "redevient votre moyen d'entrée, et l'application vous proposera aussitôt de choisir un " +
        "nouveau code. Si vous n'êtes pas à l'origine de cette demande, contactez immédiatement " +
        "votre conseiller.",
      "/app/profile.html"
    );

    notifierTelegram("securite", "Code de connexion réinitialisé", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName} (${user.email})` },
      { label: "Motif", valeur: reason },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      "Le client se reconnecte avec son mot de passe, puis choisit un nouveau code à 6 chiffres. " +
        "Le second facteur, lui, n'a pas été touché.",
    ]);

    return reply.send({
      ok: true,
      message:
        "Code de connexion réinitialisé et sessions fermées. Le client se reconnecte avec son " +
        "mot de passe, puis choisit un nouveau code à 6 chiffres.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     RÉINITIALISATION DU MOT DE PASSE — LE FILET QUI MANQUAIT

     ─────────────────────────────────────────────────────────────────────────
     LE TABLEAU DES ÉTATS D'UN TITULAIRE. C'est le raisonnement qu'on relira
     dans un an, et c'est lui qui autorise cette route à exister.

     M = le titulaire connaît un mot de passe utilisable
     C = un code à six chiffres est posé (loginCodeHash non null)
     F = le second facteur est actif (totpEnabledAt non null)

     ┌───┬───┬───┬───┬──────────────────────────────────────┬──────────────────┐
     │ # │ M │ C │ F │ Par où ce titulaire entre            │ Verdict          │
     ├───┼───┼───┼───┼──────────────────────────────────────┼──────────────────┤
     │ 1 │ ✓ │ ✗ │ ✓ │ mot de passe → second facteur        │ OK               │
     │ 2 │ ✓ │ ✗ │ ✗ │ mot de passe → enrôlement forcé      │ OK               │
     │ 3 │ ✓ │ ✓ │ ✓ │ CODE → second facteur                │ OK (tout nouveau │
     │   │   │   │   │ (le mot de passe rend un 401 uniforme)│  client)         │
     │ 4 │ ✓ │ ✓ │ ✗ │ CODE → enrôlement forcé              │ OK               │
     │ 5 │ ✗ │ ✓ │ ✓ │ CODE → second facteur                │ dégradé, DEDANS  │
     │ 6 │ ✗ │ ✓ │ ✗ │ CODE → enrôlement forcé              │ dégradé, DEDANS  │
     │ 7 │ ✗ │ ✗ │ ✓ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     │ 8 │ ✗ │ ✗ │ ✗ │ AUCUNE PORTE                         │ ⛔ ENFERMÉ       │
     └───┴───┴───┴───┴──────────────────────────────────────┴──────────────────┘

     Les lignes 5 et 6 sont « dégradées » et non enfermées : la connexion marche,
     c'est la PREUVE FORTE qui est perdue — celle qu'exigent profile.ts (changer
     d'email), security.ts (poser le PIN, enrôler une nouvelle application,
     régénérer les codes de secours) et auth.ts (changer son code à six chiffres).

     ─────────────────────────────────────────────────────────────────────────
     ⚠️ UNE QUATRIÈME COLONNE QUE CE TABLEAU N'AVAIT PAS, ET QUI A COÛTÉ UN BUG

     S = la connexion de ce NUMÉRO est suspendue (ardoise de tentatives pleine).

     Elle ne figurait nulle part parce qu'elle n'est pas en base : c'est un
     compteur en mémoire, indexé sur le numéro client, tenu à deux endroits
     (routes/auth.ts prévient, lib/authRateLimit.ts plafonne). Elle ferme
     pourtant TOUTES les portes à la fois — mot de passe ET code — pendant un
     quart d'heure. Un titulaire en ligne 1 avec S actif n'entre pas davantage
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

       7 → 1     8 → 2     5 → 3     6 → 4     1 → 1   2 → 2   3 → 3   4 → 4

     Elle déplace M de ✗ vers ✓, jamais l'inverse. Elle ne touche ni C ni F : les
     deux autres colonnes sont, littéralement, absentes de son `update`. Donc :

       · elle ne peut PAS fabriquer la ligne 7 ni la ligne 8 ;
       · elle est la SEULE route de tout le code qui en fasse sortir.

     Le test formulé comme un contrôle, celui à réappliquer à toute modification
     future de ce fichier : après l'écriture,
         porteMotDePasseOuverte ? passwordHash utilisable : loginCodeHash ≠ null
     doit rester vrai. Ici il l'est trivialement — on vient d'écrire un
     passwordHash dont le conseiller a la valeur en clair sous les yeux.

     ─────────────────────────────────────────────────────────────────────────
     LES LIGNES 7 ET 8 SONT ATTEIGNABLES AUJOURD'HUI, SANS FAUTE DE PERSONNE

     Un client de la clientèle antérieure (loginCodeHash IS NULL) qui oublie son
     mot de passe est en ligne 7 ou 8. Ni lui ni son conseiller n'ont de recours :
     login-code/reset répond 409 (« rien à réinitialiser »), 2fa/reset ne rouvre
     rien puisque le premier facteur reste le mot de passe, et aucun SMTP n'est
     garanti sur cette banque. La seule issue était un UPDATE en base, à la main,
     sans motif et sans trace. C'est ce trou que cette route ferme.

     Pire, un filet EXISTANT peut fabriquer la ligne 7. Client en ligne 5 (mot de
     passe oublié, code connu) qui perd aussi son code : le conseiller applique
     login-code/reset, loginCodeHash redevient null, la porte redevient le mot de
     passe — que le titulaire ne connaît pas. Il passe de « dedans » à
     « définitivement dehors ». Et il ne peut pas s'en prémunir seul, puisque
     changer son code exige son mot de passe (auth.ts). D'où l'avertissement
     ajouté à l'écran de réinitialisation du code (admin-panel/client.html) :
     ne jamais réinitialiser le code sans s'être assuré que le titulaire connaît
     son mot de passe — ou réinitialiser les DEUX dans le même appel.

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

     Le SECOND FACTEUR reste exigé à la connexion : cette route ne fait
     qu'ouvrir le premier. Un mot de passe dicté au téléphone ne doit pas suffire
     à entrer — sinon la procédure de secours deviendrait la marche à suivre
     d'une prise de contrôle. Le CODE à six chiffres n'est pas touché non plus :
     un client en ligne 3, 4, 5 ou 6 continue d'entrer avec son code, exactement
     comme avant, et l'écran du conseiller le dit en toutes lettres. Ni le PIN,
     ni les comptes, ni la moindre écriture comptable.

     EFFET DE BORD ASSUMÉ : `tokenVersion++` tue aussi les jetons d'enrôlement en
     vol (15 min) et les défis 2FA en cours. Un client en train de s'enrôler au
     moment du geste devra reprendre sa connexion — avec le NOUVEAU mot de passe
     s'il est en ligne 1 ou 2. Le conseiller doit le savoir avant de raccrocher :
     c'est écrit dans le message de retour.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/security/password/reset", async (request, reply) => {
    const parsed = resetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { reason } = parsed.data;

    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id }, select: CHAMPS });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    /**
     * La MÊME expression que routes/auth.ts. Elle ne décide rien ici — la route
     * fait exactement la même chose dans les deux cas — mais elle commande ce
     * qu'on DIT au titulaire et au conseiller. Leur dire que la connexion par
     * mot de passe revient, alors qu'un code est posé, serait la seule façon de
     * transformer ce filet en promesse fausse.
     */
    const porteDeConnexion = user.loginCodeHash === null;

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
       (`porteDeConnexion === false`). La tentation serait de ne lever que pour
       les clients sans code, au motif que le mot de passe n'est alors pas leur
       porte. Ce serait rouvrir le défaut sur le parcours que la fiche
       RECOMMANDE elle-même — « réinitialisez les deux pendant le même appel » :
       le titulaire aurait saturé l'ardoise partagée avec ses codes, le
       conseiller réinitialiserait le mot de passe puis le code, et la connexion
       par le mot de passe provisoire — redevenue la porte — se ferait refuser.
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
      /** Trace de l'état au moment du geste : le mot de passe ouvrait-il la connexion ? */
      porteDeConnexion,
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
      (porteDeConnexion
        ? "Un conseiller vient de réinitialiser le mot de passe de votre espace et vous l'a " +
          "communiqué de vive voix : c'est avec lui, et avec votre numéro client, que vous vous " +
          "connectez désormais. "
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
      porteDeConnexion
        ? "Toutes les sessions du compte ont été fermées. Le titulaire se reconnecte avec le mot " +
          "de passe provisoire qui lui a été dicté, puis son second facteur — inchangé."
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
      porteDeConnexion,
      message: porteDeConnexion
        ? "Mot de passe réinitialisé et sessions fermées. Dictez le mot de passe provisoire au " +
          "titulaire : c'est avec lui et son numéro client qu'il se connecte, puis avec son " +
          "application d'authentification, inchangée."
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
        "Vous vous connectez désormais avec votre seul " +
        (user.loginCodeHash ? "code à 6 chiffres" : "mot de passe") +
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
        "Double authentification désactivée et sessions fermées. Le client se connecte " +
        "désormais avec son seul " +
        (user.loginCodeHash ? "code à 6 chiffres" : "mot de passe") +
        ". Il en est notifié, et peut la réactiver lui-même depuis son profil.",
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
