import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { env } from "./env.js";
import { normalizeCustomerNumber } from "./identifiers.js";

/**
 * LIMITATION STRICTE DES TENTATIVES SUR LES CHEMINS SENSIBLES.
 *
 * Le quota global de server.ts (200–300 req/min/IP) protège le serveur, pas les
 * mots de passe : 300 essais par minute, c'est 432 000 essais par jour sur un
 * seul compte. Ce plugin pose une seconde barrière, beaucoup plus basse, sur les
 * SEULS chemins où l'on présente un secret (connexion, changement de mot de passe,
 * saisie d'un code de validation) et sur ceux qui envoient un courriel (inscription,
 * renvoi du lien de vérification), qui se prêtent au harcèlement de boîtes mail.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUI COMPTE, ET AU NOM DE QUI
 *
 * La clé de comptage est le point délicat. Deux cas :
 *
 *  • Route AUTHENTIFIÉE (changement de mot de passe, code de virement) → la clé
 *    est l'identifiant de l'utilisateur, lu dans le jeton. Si l'on comptait par
 *    IP, tous les clients d'une même entreprise (ou d'un même opérateur mobile,
 *    donc derrière un NAT commun) partageraient un compteur : le voisin ferme la
 *    porte au voisin. Le jeton est vérifié ici SIGNATURE COMPRISE — un jeton
 *    forgé ne permet donc pas de choisir son propre seau de comptage.
 *
 *  • Route ANONYME (connexion, inscription, renvoi de lien) → il n'y a pas encore
 *    d'utilisateur. On compte alors sur DEUX clés à la fois :
 *      – IP + identifiant de compte : le vrai garde-fou contre le forçage d'UN
 *        compte précis. Cet identifiant est le NUMÉRO CLIENT là où il existe
 *        (connexion client) et l'email ailleurs (inscription, renvoi de lien,
 *        connexion admin) ;
 *      – IP seule   : plafond de secours contre le balayage (un essai sur mille
 *        comptes différents ne toucherait jamais la première clé). Ce second
 *        seau est volontairement plus large (facteurIp), sinon cinq collègues
 *        derrière la même sortie internet se bloqueraient mutuellement.
 *    L'identifiant est lu dans le CORPS de la requête : ce plugin se branche donc
 *    en `preHandler`, une fois le corps analysé — en `onRequest` il serait encore
 *    vide, et la clé IP+identifiant ne se formerait jamais.
 *
 *    Aucune de ces deux clés ne tient face à un attaquant qui CHANGE d'adresse à
 *    chaque essai : le plafond par titulaire, lui, vit dans routes/auth.ts, hors
 *    de toute notion d'IP.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ON NE COMPTE QUE CE QUI EST SUSPECT
 *
 * Sur les routes où le serveur sait dire « c'est faux » (connexion, vérification
 * du mot de passe actuel), le compteur est incrémenté à l'entrée puis REMIS À ZÉRO
 * si la réponse est un succès. Un client qui se connecte correctement dix fois
 * dans l'heure n'est donc jamais gêné ; celui qui échoue cinq fois est arrêté.
 * Une réponse qui n'est ni un succès ni un mauvais secret (compte suspendu,
 * email déjà pris…) est décomptée : ce n'est pas une tentative de forçage.
 *
 * L'incrément a lieu AVANT le traitement, pas après : sinon cent requêtes lancées
 * en parallèle passeraient toutes le contrôle avant que la première ne soit comptée.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CE QUE LA RÉPONSE 429 NE DIT PAS
 *
 * Jamais le nombre d'essais restants sur une route de connexion : ce compteur
 * renseignerait un attaquant sur le rythme exact qu'il peut tenir sans être vu.
 * La réponse donne seulement le délai avant réessai (en-tête `Retry-After` et
 * champ `retryAfter`, en secondes), ce dont l'utilisateur légitime a besoin.
 *
 * Le /health de Render n'est jamais concerné : aucune règle ne le vise, et une
 * garde explicite l'écarte avant tout examen.
 */

const MINUTE = 60_000;
const QUINZE_MINUTES = 15 * MINUTE;
const UNE_HEURE = 60 * MINUTE;

/** Portée du compteur : au nom de l'utilisateur connecté, ou au nom de l'IP. */
type Portee = "utilisateur" | "anonyme";

/** « echecs » : succès = remise à zéro. « tout » : chaque requête compte. */
type Comptage = "echecs" | "tout";

interface Regle {
  /** Nom court, uniquement pour les journaux et pour préfixer les clés. */
  nom: string;
  /**
   * MÉTHODE VISÉE — et, pour une règle GET, la méthode HEAD avec elle.
   *
   * Fastify v5 auto-déclare une route HEAD pour chaque GET (`exposeHeadRoutes`,
   * activé par défaut). Tant que la reconnaissance était un `r.methode ===
   * request.method` strict, une requête HEAD ne rencontrait AUCUN compteur : le
   * plafond d'une règle GET tombait entièrement pour qui remplaçait trois
   * lettres dans sa requête. Le corps ne partait pas (HEAD n'en transmet
   * jamais), donc pas d'exfiltration — mais tout ce que le plafond borne se
   * produisait quand même : composition complète du dossier en mémoire, une
   * ligne d'audit et une notification par appel, et un `Content-Length` lisible
   * qui trahissait la taille du dossier.
   *
   * L'équivalence est traitée UNE FOIS, dans `regleDe()` ci-dessous, plutôt que
   * règle par règle : toute règle GET future en hérite sans que personne ait à
   * y penser. C'est le point qui manquait — la seule règle GET du tableau était
   * aussi la plus sensible.
   */
  methode: string;
  /**
   * MOTIF de la route tel que Fastify l'enregistre — pas l'URL reçue (voir le
   * crochet preHandler). Une expression régulière plutôt qu'une chaîne : elle
   * reconnaît aussi bien le motif paramétré `/transfers/:id/code` qu'une URL
   * concrète, ce qui garde la règle valable sur le repli des requêtes non routées.
   */
  chemin: RegExp;
  max: number;
  fenetreMs: number;
  portee: Portee;
  comptage: Comptage;
  /**
   * Multiplicateur du seau « IP seule » sur les routes anonymes. Le seau
   * IP + identifiant garde le seuil nominal ; celui de l'IP est plus large pour
   * ne pas punir plusieurs personnes légitimes partageant une sortie internet.
   */
  facteurIp: number;
  /**
   * PLAFOND PAR COMPTE, INDÉPENDANT DE L'ADRESSE IP.
   *
   * Le manque structurel de ce plugin, tant qu'il n'existait pas : TOUTES ses
   * clés anonymes préfixent par `ip:`. Un attaquant qui change de sortie
   * internet à chaque essai — un carnet de proxys coûte quelques euros —
   * retrouvait donc un seau vierge à chaque coup et pouvait marteler UN compte
   * précis indéfiniment. C'est précisément pour cela que routes/auth.ts avait dû
   * se fabriquer son propre compteur `echecsMotDePasse` hors du plugin.
   *
   * Avec ce drapeau, une règle anonyme gagne une TROISIÈME clé,
   * `${nom}|id:${identifiant}` — sans IP, au plafond nominal. Le plafond par
   * compte devient une propriété du plugin plutôt qu'une Map ad hoc dupliquée
   * dans chaque route.
   *
   * ⚠️ Il ne remplace PAS le compteur de routes/auth.ts, et ne doit pas le faire
   * disparaître : celui-là porte l'effet de bord utile (notification SECURITY au
   * titulaire, trace d'audit, alerte Telegram) que ce plugin ne sait pas
   * produire. Le plugin PLAFONNE, routes/auth.ts PRÉVIENT.
   *
   * Sans effet sur les règles de portée « utilisateur » : leur clé est déjà le
   * porteur du jeton, donc déjà indépendante de l'IP.
   */
  cleParCompte?: boolean;
  /**
   * Plafond de la SEULE clé `id:` (le compte, sans l'adresse), quand il doit
   * différer du plafond nominal. Sans effet si `cleParCompte` est absent.
   *
   * POURQUOI CE RÉGLAGE EXISTE. Un plafond par compte est, par construction, un
   * levier de déni de service : quiconque connaît l'identifiant peut le remplir
   * avec des secrets faux. Le produit a déjà accepté ce marché pour les clients
   * (« connexion-client »), où le dégât se borne à un titulaire gêné un quart
   * d'heure. Pour le BACK-OFFICE, le dégât n'est pas de même nature : c'est
   * l'unique compte qui valide les virements de toute la banque. On garde donc
   * le plafond — sans lui, un carnet de proxys donne un forçage sans limite —
   * mais on l'écarte du seuil serré des clients, pour qu'il faille un trafic
   * soutenu et visible, et non cinq requêtes, pour fermer le back-office.
   */
  maxParCompte?: number;
  /**
   * STATUTS RENDUS AU SEAU sur une règle « tout ».
   *
   * Une règle « tout » compte chaque requête, parce que chaque requête ABOUTIE
   * consomme quelque chose (un compte créé, un courriel expédié, une disposition
   * à retenir). Mais certaines réponses ne consomment RIEN et ne présentent AUCUN
   * secret : les compter revient à laisser un tiers remplir le plafond d'un
   * compte qu'il ne cherche même pas à ouvrir.
   *
   * Par défaut : `[400]` — un formulaire mal rempli ne coûte rien.
   *
   * ⚠️ CE N'EST PAS UNE PROPRIÉTÉ DU CODE 409, MAIS DE CHAQUE ROUTE. Le 409 dit
   * « clavier à redemander » sur la connexion par code — donc rien de consommé,
   * rien de présenté — mais il dit « cet email est déjà utilisé » sur
   * l'inscription. Rembourser le 409 là-bas transformerait la règle
   * « inscription » en oracle d'existence d'adresse à volume illimité : trois
   * essais par heure ne s'appliqueraient plus qu'aux emails LIBRES. D'où une
   * liste déclarée règle par règle, et non un « if (409) » global.
   */
  statutsRendus?: number[];
}

/** Statuts rendus au seau quand la règle n'en déclare pas : voir `statutsRendus`. */
const STATUTS_RENDUS_PAR_DEFAUT = [400];

/**
 * Exporté UNIQUEMENT pour les tests (test/unit/rate-limit-regles.test.ts).
 * Le reste du code accède aux règles via la closure du plugin — ne JAMAIS
 * importer REGLES depuis une route : le rate-limit est appliqué par le
 * hook, pas par un check impératif dans la route (qui ferait double
 * emploi et masquerait un trou de configuration).
 */
export const REGLES: Regle[] = [
  {
    nom: "connexion-client",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/login\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "echecs",
    facteurIp: 4,
    // Cinq mots de passe erronés par quart d'heure sur UN numéro, toutes
    // adresses confondues. Changer de proxy à chaque essai n'y change rien.
    cleParCompte: true,
  },
  {
    /**
     * PRÉPARATION DU CLAVIER MÉLANGÉ (étape entre le numéro et le code).
     *
     * Sans règle, cet écran serait un générateur gratuit de dispositions : une
     * requête, une entrée en mémoire, indéfiniment. La route ne touche PAS la
     * base — elle rend une disposition pour tout numéro bien formé, existant ou
     * non, en temps constant — elle n'est donc pas un oracle d'existence ; mais
     * elle reste un levier d'épuisement mémoire, et c'est ce que ce plafond
     * borne.
     *
     * `comptage: "tout"` : chaque appel ABOUTI consomme une ressource (une
     * disposition à retenir deux minutes). Un succès ne doit donc pas rouvrir le
     * quota. Un 400 (numéro mal formé) est rendu au seau — il ne coûte rien.
     *
     * PAS de `cleParCompte`, et c'est délibéré : quiconque connaît le numéro
     * d'un client pourrait sinon lui fermer l'écran de saisie pendant quinze
     * minutes en demandant dix claviers. Le vrai plafond par compte est sur la
     * SOUMISSION du code, là où un secret est éprouvé.
     */
    nom: "clavier-connexion",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/login\/keypad\/?$/,
    max: 15,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
  },
  {
    /**
     * SOUMISSION DU CODE À SIX CHIFFRES — la porte de connexion des clients.
     *
     * `comptage: "tout"` et NON « echecs », pour la raison exacte écrite plus
     * bas à propos de « code-2fa » : un premier facteur RÉUSSI répond 200
     * (twoFactorRequired), et une règle « echecs » remet le seau à zéro sur
     * toute réponse < 400. La boucle « 1 code juste + N codes faux » repartirait
     * intacte à chaque tour.
     *
     * `cleParCompte` : c'est ICI que se joue le garde-fou exigé. Six chiffres,
     * c'est 10^6 possibilités — un espace qui se parcourt entièrement.
     *
     * CE QUE CE PLAFOND ACHÈTE, EN ORDRES DE GRANDEUR RÉELS — et il faut les
     * lire avant de vouloir l'assouplir. Dix essais par quart d'heure et par
     * NUMÉRO, toutes adresses confondues, font 40 essais par heure, 960 par
     * jour. Sur 10^6 combinaisons : environ 2,9 ans pour un parcours complet,
     * environ 1,4 an pour atteindre 50 % de chances. C'est long, ce n'est PAS
     * « plusieurs siècles » — l'ancienne rédaction de ce commentaire se trompait
     * de deux ordres de grandeur, et c'est exactement le genre de phrase sur
     * laquelle on s'appuie pour relever un seuil.
     *
     * CE QUI REND L'ATTAQUE IMPRATICABLE N'EST DONC PAS LA DURÉE, C'EST LE
     * BRUIT. Chaque fenêtre saturée fait partir une notification SECURITY au
     * titulaire et une ligne CLIENT_LOGIN_CODE_BLOQUE au journal d'audit
     * (routes/auth.ts) : 96 alertes par jour chez la victime. La détection est
     * le second pilier, à égalité avec le plafond — qui abaisse l'un des deux
     * doit savoir qu'il s'appuie sur l'autre.
     *
     * Pour viser réellement l'ordre du siècle il faudrait descendre à 3 essais
     * par fenêtre, ou allonger la fenêtre après un premier blocage (fenêtre
     * croissante). Ni l'un ni l'autre n'est fait ici : 3 essais gênerait le
     * client légitime qui se trompe, et la fenêtre croissante demande un état
     * qui survive au redémarrage.
     *
     * `statutsRendus` : le 409 de cette route signifie « clavier périmé, en
     * voici un neuf ». Aucun secret n'y est présenté, aucune lecture en base
     * n'a lieu, aucun bcrypt n'est payé — il sort AVANT tout cela. Le compter
     * revenait à laisser quiconque connaît un numéro client fermer l'écran de
     * son titulaire pendant quinze minutes avec dix requêtes creuses, depuis dix
     * adresses : exactement la menace qui a fait écarter `cleParCompte` sur la
     * règle « clavier-connexion » voisine, et exactement le contraire de ce que
     * routes/auth.ts déclare pour son propre seau au même endroit.
     */
    nom: "code-connexion",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/login\/code\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
    cleParCompte: true,
    statutsRendus: [400, 409],
  },
  {
    /**
     * SECONDE ÉTAPE DE LA CONNEXION (code TOTP ou code de secours).
     *
     * Le motif de « connexion-client » (`…/login/?$`) ne couvre PAS ce chemin :
     * sans cette règle, la route n'était comptée par rien. Et le plafond de 5
     * essais par défi ne fermait pas la porte, puisqu'il suffisait de redemander
     * un défi — un login réussi répond 200, ce qui REMET à zéro le seau
     * « echecs » de la règle amont. Restaient les 20 req/min/IP de server.ts.
     *
     * `comptage: "tout"` et non « echecs » : un succès ne doit pas rouvrir le
     * quota, sinon la boucle « un login + cinq codes » repart intacte. Un client
     * légitime ne présente qu'un ou deux codes par connexion : 10 par quart
     * d'heure lui laisse toute la place.
     *
     * Le corps ne porte pas d'identifiant de compte (seulement le défi et le
     * code) : la clé IP + identifiant ne se forme pas, seul le seau de l'IP
     * joue — d'où facteurIp 3,
     * qui laisse respirer plusieurs clients derrière une même sortie internet.
     * Le plafond PAR TITULAIRE, lui, est posé dans routes/auth.ts : c'est celui
     * qui tient face à un attaquant qui change d'adresse.
     */
    nom: "code-2fa",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/login\/2fa\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
  },
  {
    /**
     * ENRÔLEMENT FORCÉ — étape 1 (secret + QR code).
     *
     * Route ANONYME : le client n'a pas encore de session, son jeton d'enrôlement
     * voyage dans le CORPS et non dans l'en-tête Authorization — `sujetDuJeton`
     * ne le voit donc pas, et une portée « utilisateur » compterait tout le monde
     * dans le seau de l'IP. On assume la portée anonyme ici ; le vrai garde-fou
     * par titulaire est le compteur de routes/security.ts, qui lit le jeton.
     *
     * `comptage: "tout"` : chaque appel réussi ÉCRIT un nouveau secret en base et
     * dessine un QR code. Un succès ne doit donc pas rouvrir le quota, sinon la
     * route devient un générateur gratuit. Dix par quart d'heure laisse largement
     * la place à un client qui recharge sa page ou reprend depuis un autre poste.
     */
    nom: "enrolement-2fa-debut",
    methode: "POST",
    chemin: /^\/api\/client\/security\/enroll\/start\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
  },
  {
    /**
     * ENRÔLEMENT FORCÉ — étape 2 : on y présente un code à 6 chiffres, donc un
     * secret devinable en 10^6 essais. Même raisonnement que « code-2fa » : on
     * compte TOUT, pour qu'une confirmation réussie ne remette pas le compteur à
     * zéro et n'ouvre pas la boucle « je réussis un enrôlement, je repars ».
     * Le plafond par titulaire est posé dans routes/security.ts.
     */
    nom: "enrolement-2fa-confirmation",
    methode: "POST",
    chemin: /^\/api\/client\/security\/enroll\/confirm\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
  },
  {
    /**
     * Régénération des codes de secours : mot de passe + code valide. Qui obtient
     * ces huit codes se connecte sans le téléphone du titulaire — c'est une route
     * où l'on ÉPROUVE des secrets, donc un plafond bas, au nom du porteur du jeton.
     */
    nom: "codes-secours-client",
    methode: "POST",
    chemin: /^\/api\/client\/security\/totp\/backup-codes\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    // Enrôlement d'une NOUVELLE application (changement de téléphone) : mêmes
    // secrets éprouvés, même plafond.
    nom: "reconfiguration-2fa",
    methode: "POST",
    chemin: /^\/api\/client\/security\/totp\/reconfigure\/start\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    /* ═══════════════════════════════════════════════════════════════════════
       RÉARMEMENT PAR UN TITULAIRE DISPENSÉ — étape 1 (mot de passe).
       ET LA RÈGLE QUE CES DEUX ENTRÉES APPLIQUENT : LE PLAFOND DU PLUGIN NE
       DOIT JAMAIS ÊTRE PLUS SERRÉ QUE CELUI DE LA ROUTE.

       Ces deux chemins ont longtemps été MORTS — tant que le second facteur
       était exigé de tous, aucune session ne pouvait exister sans lui. Depuis
       qu'un conseiller peut dispenser un dossier, ils sont LE chemin par
       lequel le titulaire se rend lui-même sa double authentification. Le
       fichier exige une règle nommée par route sensible : ils n'en avaient
       aucune, et c'est ce qui est réparé ici.

       CE N'EST PAS UN TROU DE FORCE BRUTE QUI EST BOUCHÉ, et il faut le dire
       honnêtement : les deux routes exigent déjà une session (requireClient)
       et sont plafonnées PAR TITULAIRE dans routes/security.ts
       (`consommerEssai`). Ce que la règle ajoute est réel mais modeste : le
       comptage a lieu en `preHandler`, donc AVANT la lecture en base et le
       bcrypt du handler, et le refus part avec un en-tête `Retry-After` que
       la route ne pose pas.

       ⚠️ LES PLAFONDS SONT RECOPIÉS DE routes/security.ts, PAS CHOISIS ICI :
       5 pour setup, 10 pour enable. Un plafond plus bas — 5 sur enable, par
       exemple — serait atteint AVANT celui de la route et retirerait au
       titulaire une marge que le produit lui a délibérément accordée : dix
       codes, parce qu'un téléphone dont l'horloge dérive en fait rater
       plusieurs d'affilée à quelqu'un de parfaitement légitime. Resserrer
       ici, ce serait décider ailleurs, en silence, une chose déjà décidée là-bas.
       À plafonds égaux les deux barrières se ferment sur le même essai :
       cette règle ne peut donc créer AUCUN état de blocage nouveau — et un
       titulaire dispensé n'est de toute façon jamais enfermé, il continue
       d'entrer par son mot de passe ou son code pendant les 15 minutes.

       `comptage: "echecs"` : la route remet elle-même son compteur à zéro
       (`effacerEssais`) dès que le mot de passe est bon. Compter « tout »
       ferait diverger les deux barrières et bloquerait un titulaire qui
       reprend son enrôlement plusieurs fois de suite avec le BON mot de
       passe — un refus pour un geste juste. Le 409 « déjà active » est rendu
       au seau par le traitement commun : ce n'est pas un secret jugé.
       ═══════════════════════════════════════════════════════════════════════ */
    nom: "reactivation-2fa-mot-de-passe",
    methode: "POST",
    chemin: /^\/api\/client\/security\/totp\/setup\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    /* Étape 2 : le code à 6 chiffres de l'application. Plafond recopié de
       routes/security.ts (`consommerEssai(user.id, "totp-enable", 10)`) —
       voir l'encadré de la règle précédente pour le pourquoi de la recopie.

       « echecs » ici, alors que les autres routes à six chiffres du fichier
       (code-2fa, enrolement-2fa-confirmation) comptent « tout » : la
       différence est que là-bas un succès rend une SESSION et laisse la route
       ouverte au coup suivant, donc le seau ne doit pas se rouvrir. Ici un
       succès ACTIVE le second facteur, et la route ne répond plus alors que
       409 — après un succès il n'y a tout simplement plus rien à deviner. */
    nom: "reactivation-2fa-code",
    methode: "POST",
    chemin: /^\/api\/client\/security\/totp\/enable\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    /**
     * RÉINITIALISATION ADMINISTRATIVE du second facteur d'un client.
     *
     * Rien à deviner ici — l'appelant est déjà administrateur — mais c'est
     * l'action la plus lourde du back-office : elle retire une protection et
     * ferme les sessions du titulaire. `comptage: "tout"` et un plafond bas
     * bornent les dégâts d'un jeton d'administrateur volé, qui ne pourra pas
     * réarmer la clientèle entière en quelques secondes. Dix par quart d'heure
     * dépasse de loin le rythme d'un conseiller au téléphone.
     */
    nom: "reinitialisation-2fa-admin",
    methode: "POST",
    chemin: /^\/api\/admin\/users\/[^/]+\/security\/2fa\/reset\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    /**
     * DISPENSE DE SECOND FACTEUR, et son retrait. Même raisonnement que la règle
     * ci-dessus, en plus lourd : `exempt` ne réarme pas une protection, il la
     * RETIRE — un jeton d'administrateur volé qui rejouerait ce geste sur toute
     * la clientèle laisserait derrière lui des comptes joignables avec un seul
     * secret. Les règles de ce tableau sont nommées une par une : sans cette
     * ligne, les deux routes ne seraient comptées par RIEN d'autre que le débit
     * global de server.ts.
     *
     * Les deux chemins partagent une règle, donc un seau : c'est voulu. Ce sont
     * les deux faces d'une même décision, et personne n'a de raison légitime de
     * les alterner à un rythme soutenu.
     *
     * `comptage: "tout"` : le succès compte comme l'échec — un appel qui
     * réussit est justement celui qui fait le dégât.
     */
    nom: "dispense-2fa-admin",
    methode: "POST",
    chemin: /^\/api\/admin\/users\/[^/]+\/security\/2fa\/(exempt|require)\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    /**
     * REMISE À ZÉRO ADMINISTRATIVE DU CODE DE CONNEXION. Même raisonnement que
     * la règle ci-dessus : rien à deviner (l'appelant est administrateur), mais
     * l'action retire une protection et rouvre la porte du mot de passe. Un
     * jeton d'administrateur volé ne doit pas pouvoir la rejouer sur la
     * clientèle entière en quelques secondes.
     */
    nom: "reinitialisation-code-admin",
    methode: "POST",
    chemin: /^\/api\/admin\/users\/[^/]+\/security\/login-code\/reset\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    /**
     * RÉINITIALISATION ADMINISTRATIVE DU MOT DE PASSE D'UN CLIENT.
     *
     * Règle JUMELLE des deux précédentes, et pas seulement par symétrie : sans
     * elle, cette route ne serait comptée par RIEN — les règles de ce tableau
     * sont nommées une par une, il n'y a pas de filet générique derrière. Rien à
     * deviner ici (l'appelant est déjà administrateur), mais l'action REMPLACE
     * un secret et ferme les sessions du titulaire. Un jeton d'administrateur
     * volé ne doit pas pouvoir rejouer le geste sur la clientèle entière en
     * quelques secondes — il repartirait avec un mot de passe valide par client.
     *
     * `comptage: "tout"` : le succès compte comme l'échec. Ici tout appel
     * réussit (il n'y a pas de 409 « rien à faire » sur cette route, un
     * passwordHash existe toujours) — ne compter que les échecs reviendrait à
     * ne rien compter du tout.
     *
     * Dix par quart d'heure dépasse de loin le rythme d'un conseiller au
     * téléphone, qui dicte un mot de passe caractère par caractère.
     */
    nom: "reinitialisation-mot-de-passe-admin",
    methode: "POST",
    chemin: /^\/api\/admin\/users\/[^/]+\/security\/password\/reset\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    /**
     * CONNEXION AU BACK-OFFICE — le compte qui valide les virements et lit les
     * pièces d'identité.
     *
     * Il n'avait, lui, aucune clé par compte : ses seaux étaient tous préfixés
     * par `ip:`, si bien que quarante mots de passe erronés depuis quarante
     * adresses passaient sans rencontrer un seul 429 (mesuré). Le seul frein
     * réel était le débit du hachage. La porte du client, elle, portait déjà un
     * plafond par numéro DOUBLÉ d'un second facteur obligatoire : la porte la
     * plus sensible du produit était devenue la moins gardée.
     *
     * `identifiantDuCorps` lit l'email de ce corps (il n'y a pas de numéro
     * client ici), la clé `id:` se forme donc sans rien changer d'autre.
     *
     * `maxParCompte: 15` et non 5 : voir le commentaire de ce champ. Quinze
     * essais par quart d'heure, c'est 1 440 par jour — négligeable devant un mot
     * de passe alphanumérique, et sans commune mesure avec le forçage illimité
     * d'avant — tout en demandant à qui voudrait fermer le back-office un
     * trafic trois fois plus soutenu, donc trois fois plus visible.
     *
     * Comme partout, le plugin PLAFONNE et routes/auth.ts PRÉVIENT : le
     * compteur par titulaire posé là-bas porte la trace d'audit et l'alerte
     * Telegram, que ce plugin ne sait pas produire.
     */
    nom: "connexion-admin",
    methode: "POST",
    chemin: /^\/api\/auth\/admin\/login\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "echecs",
    facteurIp: 4,
    cleParCompte: true,
    maxParCompte: 15,
  },
  {
    // Inscription : rien à « deviner », mais chaque appel crée un compte et,
    // à terme, expédie un courriel. On compte donc TOUTES les requêtes.
    nom: "inscription",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/register\/?$/,
    max: 3,
    fenetreMs: UNE_HEURE,
    portee: "anonyme",
    comptage: "tout",
    /**
     * Élargissement VOLONTAIREMENT modeste. La règle « 3 par heure » est tenue
     * là où elle a un sens : le seau IP + email, qui reste à 3. Le seau de l'IP
     * seule, lui, ne sert qu'à freiner l'ouverture en série de comptes jetables ;
     * le garder à 3 fermait la banque à toute une sortie internet partagée —
     * entreprise, cybercafé, et surtout les opérateurs mobiles, dont des milliers
     * d'abonnés sortent derrière une poignée d'adresses (CGNAT) : trois ouvertures
     * de compte par heure pour l'ensemble d'un opérateur.
     */
    facteurIp: 3,
  },
  {
    // Renvoi du lien de vérification : le levier idéal pour inonder la boîte
    // mail d'un tiers. Même raisonnement, seuil identique.
    nom: "renvoi-verification",
    methode: "POST",
    chemin: /^\/api\/auth\/verify\/resend\/?$/,
    max: 3,
    fenetreMs: UNE_HEURE,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    nom: "mot-de-passe-client",
    methode: "PUT",
    chemin: /^\/api\/client\/profile\/password\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    nom: "email-client",
    methode: "PUT",
    chemin: /^\/api\/client\/profile\/email\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    nom: "mot-de-passe-admin",
    methode: "PUT",
    chemin: /^\/api\/admin\/profile\/password\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    // Saisie du code de validation d'un virement. Particularité : la route répond
    // 200 même si le code est faux (seul un conseiller le vérifie), le serveur ne
    // peut donc PAS distinguer l'échec du succès — on compte tout, avec un seuil
    // relevé pour laisser place aux fautes de frappe d'un usage normal.
    nom: "code-virement",
    methode: "POST",
    // `[^/]+` couvre le motif enregistré (« :id ») comme un identifiant concret.
    chemin: /^\/api\/client\/transfers\/[^/]+\/code\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
  {
    /**
     * EXPORT DES DONNÉES PERSONNELLES (portabilité RGPD, art. 20).
     *
     * C'est la réponse la plus dense du produit : état civil, numéro de pièce
     * d'identité, comptes, IBAN, tout le grand livre, toute la correspondance
     * avec la banque, en un seul fichier. Rien à y deviner — le demandeur est
     * déjà authentifié — mais deux choses sont à borner : le COÛT (chaque appel
     * lit et sérialise l'intégralité d'un dossier en mémoire) et
     * l'EXFILTRATION (un jeton volé y trouve, en une requête, ce qu'il faudrait
     * autrement des dizaines d'appels à rassembler).
     *
     * `comptage: "tout"` et NON « echecs », et c'est le point qui décide de la
     * valeur de cette règle. Une règle « echecs » remet le seau à zéro sur
     * toute réponse < 400 : or ici c'est précisément le SUCCÈS qui coûte et qui
     * exfiltre. Elle laisserait donc un jeton volé exporter sans fin — le
     * contraire exact de ce qu'on cherche. Même raisonnement que
     * « clavier-connexion » et « code-connexion » plus haut.
     *
     * `portee: "utilisateur"` : la clé est le porteur du jeton, donc déjà
     * indépendante de l'adresse IP — `cleParCompte` n'aurait rien à ajouter
     * (il ne joue que sur les règles anonymes), et compter par IP ferait
     * partager un compteur à tous les clients d'un même opérateur mobile.
     *
     * `max: 3` sur UNE HEURE. Ce qu'on achète : un titulaire légitime exporte
     * ses données une fois, éventuellement deux s'il s'est trompé de dossier de
     * téléchargement — trois par heure ne le gêne jamais. Un jeton volé, lui,
     * ne peut plus faire de cette route un robinet. ⚠️ Qui relèverait ce seuil
     * doit savoir qu'il achète, à chaque unité, une copie complète du dossier
     * d'un client. La trace, elle, reste le second pilier : chaque export
     * dépose une ligne CLIENT_DATA_EXPORTED au journal ET une notification chez
     * le titulaire (routes/clientExport.ts), donc un abus se voit.
     */
    nom: "export-donnees",
    methode: "GET",
    chemin: /^\/api\/client\/export\/?$/,
    max: 3,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
    /**
     * 404 RENDU AU SEAU, en plus du 400 par défaut.
     *
     * Cette règle couvre désormais HEAD autant que GET (voir `methode`), et la
     * route cliente refuse HEAD par `exposeHeadRoute: false` : une requête HEAD
     * ressort donc en 404 SANS avoir rien composé, rien journalisé, rien
     * notifié. La compter consommerait un des trois exports auxquels le
     * titulaire a droit dans l'heure — un inconnu, ou un jeton volé, pourrait
     * ainsi lui fermer l'exercice de son droit sans rien obtenir. Un 404 ne
     * coûte rien au serveur : il est rendu.
     * Le 429 n'a pas à figurer ici : le plugin ne se compte jamais lui-même.
     */
    statutsRendus: [400, 404],
  },
  {
    /**
     * CONNEXION ADMIN — ÉTAPE 2 (code TOTP ou code de secours).
     *
     * Même raisonnement que « code-2fa » côté client : 10 par quart d'heure,
     * comptage de TOUT (un succès ne doit pas rouvrir le quota — sinon la
     * boucle « un login + cinq codes » recommence intacte). Le corps ne
     * porte pas d'email (seulement le challenge et le code), d'où portée
     * anonyme et facteurIp 3 pour laisser respirer plusieurs admins
     * derrière une même sortie internet.
     */
    nom: "admin-login-2fa",
    methode: "POST",
    chemin: /^\/api\/auth\/admin\/login\/totp\/?$/,
    max: 10,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "tout",
    facteurIp: 3,
  },
  {
    /**
     * REVÉRIFICATION 2FA « SUDO » pour les actions sensibles admin.
     * Compté au porteur du jeton (session admin active). 5 essais ratés
     * par quart d'heure — l'admin qui cherche son téléphone redemande
     * un code, pas trente.
     */
    nom: "admin-sudo",
    methode: "POST",
    chemin: /^\/api\/admin\/me\/security\/sudo\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },
  {
    /**
     * Routes de gestion 2FA côté admin (setup / enable / disable /
     * backup-codes). Le disable et la régénération de codes exposent des
     * secrets si on les éprouve ; 5 essais par quart d'heure et par
     * admin — mêmes bornes que côté client.
     */
    nom: "admin-2fa-reglage",
    methode: "POST",
    chemin: /^\/api\/admin\/me\/security\/totp\/(enable|disable|backup-codes\/regenerate)\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "utilisateur",
    comptage: "echecs",
    facteurIp: 1,
  },

  /* ═══════════════════════════════════════════════════════════════════
     RATE-LIMIT PAR ENDPOINT — COÛT ET EXFILTRATION

     Le plafond global par IP posé dans server.ts (300 req/min sur
     /api/*) est large : il protège d'un déni de service brut, pas des
     usages ciblés qui exploitent une route coûteuse ou riche en
     données. Les règles ci-dessous calibrent au cas par cas.

     RÈGLE DE DÉCISION (à rouvrir avant d'en ajouter d'autres) :

     1. `portee: "utilisateur"` dès que la route est AUTHENTIFIÉE —
        compter par IP ferait partager un compteur à tous les clients
        d'un même opérateur mobile, et ne gênerait pas l'attaquant qui
        tourne derrière un pool d'IP.
     2. `comptage: "tout"` pour les routes qui exfiltrent ou coûtent
        AU SUCCÈS (PDF, documents, export) — « echecs » remettrait le
        seau à zéro sur chaque succès, laissant un jeton volé exporter
        sans fin.
     3. Pour les écritures légitimes (virement, bénéficiaire,
        document uploadé), fenêtre horaire plutôt que quart d'heure :
        on veut couvrir une session d'un client qui fait plusieurs
        actions d'affilée, pas restreindre son usage.
     ═════════════════════════════════════════════════════════════════ */

  {
    /**
     * TÉLÉCHARGEMENT DE RELEVÉS, CERTIFICATS IBAN, AVIS DE VIREMENT.
     *
     * Chaque appel compose un PDF en mémoire — ~500 ms de CPU, ~200 ko
     * en bande passante. Un titulaire légitime télécharge rarement plus
     * d'une poignée de PDF par séance ; un jeton volé, lui, en demande
     * un par compte et par mois, et épuise la machine sans jamais lire.
     *
     * Trente par heure couvre un client qui vérifie ses soldes de
     * douze mois sur plusieurs comptes (12 × 2 comptes = 24 relevés,
     * marge). Un usage réel au-delà est rare et un PRÉTEXTE à une
     * revérification métier — pas bloquant, mais signalé par le 429.
     *
     * Sur SUCCÈS compté : un PDF qui a été rendu ne doit pas « rendre
     * sa place » dans le quota. Même raisonnement qu'export-donnees.
     */
    nom: "documents-client-pdf",
    methode: "GET",
    chemin:
      /^\/api\/client\/(accounts\/[^/]+\/(statement|iban-certificate)|transfers\/[^/]+\/notice)\/?$/,
    max: 30,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * UPLOAD DE PIÈCES JUSTIFICATIVES (chiffrement + écriture disque).
     *
     * Une pièce peut peser plusieurs mégaoctets, et chaque dépôt
     * déclenche le chiffrement AES-GCM côté serveur. Un client en
     * ouverture de compte en dépose typiquement 3-5 (CNI recto/verso,
     * justif. de domicile, RIB). Vingt par heure couvre les erreurs
     * de scan répétées sans borner l'usage réel. Au-delà, c'est soit
     * une erreur applicative à investiguer, soit un abus.
     */
    nom: "upload-documents-client",
    methode: "POST",
    chemin: /^\/api\/client\/documents\/[^/]+\/?$/,
    max: 20,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * CRÉATION DE VIREMENT. Pas la route qui coûte le plus en CPU,
     * mais celle qui PRODUIT les effets de bord les plus visibles
     * (virement en PENDING, notification admin, notification client).
     * Un jeton volé qui crée 300 virements en une minute inonde le
     * back-office même si aucun ne sera jamais approuvé.
     *
     * Vingt par heure couvre un client qui rebondit entre plusieurs
     * bénéficiaires pour un même salaire à répartir (~5 virements en
     * dix minutes, laisse la place). Au-dessus, le 429 est un signal
     * net — à relâcher que si une vraie remontée client arrive.
     */
    nom: "creation-virement",
    methode: "POST",
    chemin: /^\/api\/client\/transfers\/?$/,
    max: 20,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * CRÉATION DE BÉNÉFICIAIRE. Même famille : écriture avec effets de
     * bord (notification, gel 24 h), 429 bien préférable à 300
     * bénéficiaires zombies par minute dans une base clientèle.
     *
     * Dix par heure couvre le pire cas « saisie manuelle d'un carnet
     * d'adresses à l'arrivée sur le service ». Exceptionnel ; un 429
     * se lève tout seul au bout d'une heure.
     */
    nom: "creation-beneficiaire",
    methode: "POST",
    chemin: /^\/api\/client\/beneficiaries\/?$/,
    max: 10,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * EXPORTS ADMIN — RELEVÉS ET DOSSIER CLIENT COMPLET.
     *
     * Côté admin, GET /api/admin/accounts/:id/statement et
     * /api/admin/users/:id/export sortent les mêmes informations que
     * côté client, parfois plus (le dossier admin inclut la messagerie
     * complète). Un admin compromis qui scrape toute la base en passe
     * par là. Cent par heure couvre une journée de back-office intensif
     * (une centaine de dossiers consultés en une heure, c'est déjà un
     * admin qui tape vite) et marque au-delà un pattern anormal qui
     * mérite le 429 — et la trace dans AuditLog qui va avec.
     */
    nom: "exports-admin",
    methode: "GET",
    chemin: /^\/api\/admin\/(accounts\/[^/]+\/statement|users\/[^/]+\/export)\/?$/,
    max: 100,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * RECHERCHE / LISTE DES CLIENTS CÔTÉ ADMIN.
     *
     * GET /api/admin/users accepte ?search=… et scanne la table. Un
     * admin compromis qui scrape tous les clients y fait des lots de
     * 100 (pagination par défaut) en boucle ; ce plafond le ralentit
     * sans gêner un usage légitime (un conseiller qui regarde des
     * dossiers consécutivement ne dépasse pas 10-20 listages par
     * minute). On compte par admin, pas par IP : plusieurs conseillers
     * derrière le même proxy d'entreprise ne doivent pas se gêner.
     *
     * Soixante par minute, c'est déjà une recherche par seconde en
     * moyenne — au-delà, c'est un script, pas un humain.
     */
    nom: "recherche-clients-admin",
    methode: "GET",
    chemin: /^\/api\/admin\/users\/?$/,
    max: 60,
    fenetreMs: MINUTE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },

  {
    /**
     * AJUSTEMENT MANUEL DE SOLDE (crédit/débit par un admin).
     *
     * Opération déjà sudo-gated (voir routes/admin.ts) ET tracée dans
     * AuditLog. Le rate-limit ajoute une troisième couche : même avec
     * une session admin ET un sudo-token valide, on ne peut pas poser
     * mille ajustements à la minute. Vingt par heure couvre une journée
     * intensive de rectifications ; au-delà, c'est un signe qu'un
     * script tourne — ou qu'il faut refaire la procédure autrement.
     */
    nom: "ajustement-solde-admin",
    methode: "POST",
    chemin: /^\/api\/admin\/accounts\/[^/]+\/adjustment\/?$/,
    max: 20,
    fenetreMs: UNE_HEURE,
    portee: "utilisateur",
    comptage: "tout",
    facteurIp: 1,
  },
];

// ─────────────────────────────────────────────────────────────────────────────
// Mémoire des compteurs
// ─────────────────────────────────────────────────────────────────────────────

interface Seau {
  /** Nombre d'essais retenus dans la fenêtre en cours. */
  compte: number;
  /** Horodatage du premier essai de la fenêtre : elle expire à `debut + fenetreMs`. */
  debut: number;
  /** Recopié depuis la règle, pour purger sans avoir à retrouver la règle. */
  fenetreMs: number;
}

/**
 * Compteurs en mémoire du processus.
 *
 * Assumé : OpenBanking tourne en une seule instance sur Render. Un stockage partagé
 * (Redis) ne deviendrait nécessaire qu'au jour où l'on passerait à plusieurs
 * instances — sinon un attaquant obtiendrait N fois le quota en tournant entre
 * elles. Un redémarrage remet les compteurs à zéro : c'est le prix d'un plugin
 * sans dépendance, et un redémarrage n'est pas quelque chose qu'un attaquant
 * déclenche à volonté.
 */
const seaux = new Map<string, Seau>();

/** Au-delà, on purge agressivement : un plugin de sécurité ne doit pas devenir une fuite mémoire. */
const TAILLE_MAX = 50_000;

function maintenant(): number {
  return Date.now();
}

function purger(now: number) {
  for (const [cle, seau] of seaux) {
    if (now - seau.debut >= seau.fenetreMs) seaux.delete(cle);
  }
  // Filet de dernier recours : si un flot d'IP distinctes gonfle encore la table
  // après la purge, on la vide. Perdre les compteurs vaut mieux que saturer la
  // mémoire du processus — et le quota global de server.ts reste en place.
  if (seaux.size > TAILLE_MAX) seaux.clear();
}

/** Lit le seau, en réinitialisant la fenêtre si la précédente est expirée. */
function lireSeau(cle: string, fenetreMs: number, now: number): Seau {
  const existant = seaux.get(cle);
  if (existant && now - existant.debut < existant.fenetreMs) return existant;
  const frais: Seau = { compte: 0, debut: now, fenetreMs };
  seaux.set(cle, frais);
  return frais;
}

// ─────────────────────────────────────────────────────────────────────────────
// Clés
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Identifiant du porteur du jeton, signature vérifiée.
 *
 * On ne s'appuie pas sur `request.auth` : ce plugin est enregistré à la racine,
 * ses crochets s'exécutent donc AVANT le `requireClient` des routes, qui n'a pas
 * encore rempli `request.auth`. Vérifier la signature soi-même est aussi ce qui
 * empêche de fabriquer un `sub` arbitraire pour se donner un compteur neuf.
 */
function sujetDuJeton(request: FastifyRequest): string | null {
  const entete = request.headers.authorization;
  if (!entete?.startsWith("Bearer ")) return null;
  try {
    const charge = jwt.verify(entete.slice("Bearer ".length), env.jwtSecret);
    if (typeof charge === "string" || !charge) return null;
    const sub = (charge as { sub?: unknown }).sub;
    return typeof sub === "string" && sub.length > 0 ? sub : null;
  } catch {
    return null;
  }
}

/**
 * IDENTIFIANT DE COMPTE présent dans le corps — numéro client d'abord, email ensuite.
 *
 * La connexion client ne porte plus d'email : son corps est {customerNumber,
 * password}. Ne lire que `corps.email` faisait donc disparaître la clé serrée
 * « par compte » sur la route la plus sensible de la banque, et il ne restait
 * que le seau de l'IP — élargi par facteurIp, donc à 20 essais, partagés par
 * tous les clients d'une même sortie internet.
 *
 * Les autres règles anonymes (inscription, renvoi de vérification, connexion
 * admin) continuent d'y trouver leur email : l'ordre de lecture les laisse
 * intactes, puisqu'elles ne portent pas de numéro client.
 */
function identifiantDuCorps(request: FastifyRequest): string | null {
  const corps = request.body;
  if (!corps || typeof corps !== "object") return null;

  const numero = normalizeCustomerNumber((corps as { customerNumber?: unknown }).customerNumber);
  if (numero) return `num:${numero}`;

  const brut = (corps as { email?: unknown }).email;
  if (typeof brut !== "string") return null;
  const canonique = brut.trim().toLowerCase();
  // Borné : un « email » de 4 Ko ne doit pas devenir une clé de 4 Ko en mémoire.
  return canonique.length > 0 && canonique.length <= 254 ? `mail:${canonique}` : null;
}

/**
 * Règle applicable à cette requête, HEAD compris.
 *
 * Une requête HEAD est traitée comme le GET dont Fastify l'a dérivée : même
 * règle, même seau, même plafond. Sans cela, HEAD contournait intégralement le
 * plafond de l'export (mesuré : GET → 429 pendant que HEAD → 200, avec une
 * ligne d'audit et une notification produites à chaque appel).
 */
function regleDe(methodeRequete: string, chemin: string): Regle | undefined {
  return REGLES.find(
    (r) =>
      (r.methode === methodeRequete || (r.methode === "GET" && methodeRequete === "HEAD")) &&
      r.chemin.test(chemin)
  );
}

interface CleComptee {
  cle: string;
  max: number;
}

function clesDeLaRequete(regle: Regle, request: FastifyRequest): CleComptee[] {
  const ip = request.ip || "ip-inconnue";

  if (regle.portee === "utilisateur") {
    const sujet = sujetDuJeton(request);
    // Sans jeton valide la route répondra 401 : on compte quand même, par IP,
    // pour qu'un anonyme ne puisse pas marteler la route indéfiniment.
    return sujet
      ? [{ cle: `${regle.nom}|u:${sujet}`, max: regle.max }]
      : [{ cle: `${regle.nom}|ip:${ip}`, max: regle.max }];
  }

  const cles: CleComptee[] = [{ cle: `${regle.nom}|ip:${ip}`, max: regle.max * regle.facteurIp }];
  const identifiant = identifiantDuCorps(request);
  if (identifiant) {
    cles.push({ cle: `${regle.nom}|ip+id:${ip}|${identifiant}`, max: regle.max });
    /**
     * TROISIÈME CLÉ : le compte SEUL, sans l'adresse. C'est la seule des trois
     * qui tienne face à un attaquant qui change de sortie internet à chaque
     * essai — les deux autres lui rendent un seau vierge à chaque coup.
     * Au plafond NOMINAL : c'est le nombre d'essais qu'un compte tolère, quel
     * que soit le nombre de machines qui les présentent.
     */
    if (regle.cleParCompte) {
      cles.push({ cle: `${regle.nom}|id:${identifiant}`, max: regle.maxParCompte ?? regle.max });
    }
  }
  return cles;
}

/* ═══════════════════════════════════════════════════════════════════════════
   ARDOISE D'UN NUMÉRO CLIENT — LECTURE ET EFFACEMENT DEPUIS LE BACK-OFFICE

   Ces deux fonctions sont la SEULE porte ouverte sur `seaux` depuis l'extérieur
   du plugin, et elles sont volontairement étroites. Elles ne connaissent qu'un
   numéro client, ne touchent QUE les clés indexées sur un compte, et ne peuvent
   pas être détournées pour effacer le plafond d'une adresse IP ni celui d'une
   autre règle.

   POURQUOI IL A FALLU LES ÉCRIRE, ET QUEL DÉFAUT ELLES FERMENT

   La réinitialisation administrative du mot de passe (routes/adminSecurity.ts)
   remplace le secret mais NE LEVAIT PAS la suspension attachée au numéro. Or le
   motif le plus fréquent d'appeler son conseiller est justement d'avoir DÉJÀ
   essayé plusieurs fois. Mesuré avant correction : six mots de passe erronés
   (« 1:401 2:401 3:401 4:401 5:401 6:429 »), puis une réinitialisation qui rend
   200 avec un mot de passe provisoire, puis une connexion présentant CE MOT DE
   PASSE EXACT → 429, `retryAfter: 898`. Le titulaire se voyait refuser, pendant
   un quart d'heure, le secret que son conseiller venait de lui dicter — et le
   conseiller, voyant échouer ce qu'il venait de donner, était poussé vers le
   seul geste que la fiche déclare dangereux : recommencer, ce qui TUE le mot de
   passe déjà dicté.

   ─────────────────────────────────────────────────────────────────────────────
   POURQUOI EFFACER NE DESSERRE AUCUN PLAFOND SUR UN SECRET VIVANT

   La règle est simple et doit le rester : on n'efface l'ardoise d'une porte que
   lorsque le secret qu'elle protège VIENT D'ÊTRE REMPLACÉ. C'est pourquoi
   `effacerSeauxConnexionMotDePasse` ne touche QUE la règle « connexion-client »
   — la porte du mot de passe — et JAMAIS « code-connexion ». Le code à six
   chiffres n'est pas remplacé par une réinitialisation de mot de passe : son
   plafond (dix essais par quart d'heure et par numéro, toutes adresses
   confondues) reste donc intégralement en place, et c'est lui qui continue de
   borner le parcours des 10^6 combinaisons.

   Ce qui est effacé ne protégeait plus rien : le mot de passe visé par ces
   essais n'existe plus, il vient d'être écrasé par un secret tiré au hasard par
   le serveur. Et le geste n'est pas gratuit — il exige un administrateur
   authentifié, un motif écrit, il laisse une ligne d'audit, notifie le titulaire
   et part sur Telegram.

   NE PAS ÉTENDRE CES FONCTIONS À LA CLÉ `ip:`. Ce seau-là n'appartient pas au
   titulaire mais à une sortie internet partagée : l'effacer au nom d'un compte
   reviendrait à rendre du quota à tous ceux qui sont derrière la même adresse,
   y compris à qui martèle un AUTRE numéro depuis la même. Le plafond `ip:` de
   « connexion-client » vaut quatre fois le plafond nominal (vingt essais) : il
   n'est jamais le premier atteint par un titulaire qui se trompe sur son seul
   compte, et il n'a donc pas à être levé ici.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Nom de la règle qui garde la porte du MOT DE PASSE. */
const REGLE_PORTE_MOT_DE_PASSE = "connexion-client";
/** Nom de la règle qui garde la porte du CODE à six chiffres. */
const REGLE_PORTE_CODE = "code-connexion";
/**
 * Nom de la règle qui garde la PREMIÈRE des deux requêtes de la porte du code :
 * la demande de disposition du clavier mélangé.
 *
 * Elle n'éprouve aucun secret — mais sans clavier, il n'y a pas de positions à
 * envoyer, donc pas de connexion possible. Voir `effacerSeauxClavierConnexion`.
 */
const REGLE_CLAVIER = "clavier-connexion";

/**
 * Clés indexées sur le COMPTE pour une règle donnée : `…|id:num:<numéro>` et
 * tous les `…|ip+id:<ip>|num:<numéro>`, l'adresse variant d'un essai à l'autre.
 *
 * La clé `ip:` est délibérément absente : voir l'encadré ci-dessus.
 */
function clesDuNumero(regle: string, numero: string): string[] {
  const identifiant = `num:${numero}`;
  const trouvees: string[] = [];
  const cleCompte = `${regle}|id:${identifiant}`;
  if (seaux.has(cleCompte)) trouvees.push(cleCompte);
  const prefixe = `${regle}|ip+id:`;
  const suffixe = `|${identifiant}`;
  for (const cle of seaux.keys()) {
    // `endsWith` sur `|num:<numéro>` : un numéro client fait exactement dix
    // chiffres (lib/identifiers.ts), deux numéros distincts ne peuvent donc pas
    // être l'un le suffixe de l'autre.
    if (cle.startsWith(prefixe) && cle.endsWith(suffixe)) trouvees.push(cle);
  }
  return trouvees;
}

/**
 * Efface l'ardoise de la porte du MOT DE PASSE pour ce numéro client.
 *
 * À n'appeler QUE depuis une route qui vient d'écrire un nouveau `passwordHash`.
 * Rend le nombre de seaux effacés — pour la trace d'audit, jamais pour une
 * réponse rendue à un anonyme.
 */
export function effacerSeauxConnexionMotDePasse(numero: string): number {
  const cles = clesDuNumero(REGLE_PORTE_MOT_DE_PASSE, numero);
  for (const cle of cles) seaux.delete(cle);
  return cles.length;
}

/**
 * Efface l'ardoise de la porte du CODE À SIX CHIFFRES pour ce numéro client.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI CETTE FONCTION EXISTE MAINTENANT, ET PAS AVANT
 *
 * L'encadré ci-dessus dit, et continue de dire, que `effacerSeauxConnexionMotDePasse`
 * ne doit JAMAIS toucher « code-connexion » : la réinitialisation d'un mot de
 * passe ne remplace pas le code, dont le plafond garde donc un secret VIVANT.
 * Cette fonction-ci n'affaiblit pas cette règle, elle l'applique dans l'autre
 * sens — la règle est « on efface l'ardoise d'une porte quand le secret qu'elle
 * protège vient d'être REMPLACÉ », et il existe désormais une route qui remplace
 * le code : POST /api/admin/users/:id/security/login-code/set.
 *
 * ⚠️ À N'APPELER QUE depuis une route de back-office authentifiée qui vient
 * d'écrire un NOUVEAU `loginCodeHash`. Jamais après un simple effacement du code,
 * jamais depuis une route anonyme : ce serait donner à qui connaît un numéro le
 * moyen de remettre son propre compteur à zéro, donc de parcourir les 10^6
 * combinaisons sans plafond.
 *
 * CE QU'ELLE NE FAIT PAS ET NE DOIT PAS FAIRE : toucher la clé `ip:`, qui
 * appartient à une sortie internet partagée et non à ce titulaire — même raison
 * qu'au-dessus, et `clesDuNumero` l'exclut par construction.
 *
 * POURQUOI L'OMETTRE SERAIT UN DÉFAUT MESURABLE, et non un excès de prudence :
 * le titulaire appelle son conseiller PARCE QU'il a déjà essayé. Ses dix essais
 * de code sont donc consommés au moment précis où le conseiller lui en pose un
 * nouveau. Sans cette levée, le serveur refuserait par 429, pendant un quart
 * d'heure, le code que le conseiller vient de dicter — exactement le piège
 * mesuré et corrigé sur la porte du mot de passe, reproduit sur l'autre porte.
 *
 * Rend le nombre de seaux effacés — pour la trace d'audit, jamais pour une
 * réponse rendue à un anonyme.
 */
export function effacerSeauxConnexionCode(numero: string): number {
  const cles = clesDuNumero(REGLE_PORTE_CODE, numero);
  for (const cle of cles) seaux.delete(cle);
  return cles.length;
}

/**
 * Efface l'ardoise du CLAVIER MÉLANGÉ pour ce numéro client.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI ELLE EXISTE, ET QUEL DÉFAUT MESURÉ ELLE FERME
 *
 * La porte du code se franchit en DEUX requêtes : on demande d'abord une
 * disposition (POST /api/auth/client/login/keypad), on soumet ensuite des
 * POSITIONS lues sur elle (POST /api/auth/client/login/code). Lever la seule
 * ardoise « code-connexion » ne suffit donc pas : sans clavier, il n'y a rien à
 * soumettre. Le piège que `effacerSeauxConnexionCode` referme se contentait de
 * remonter d'une requête en amont.
 *
 * MESURÉ, avant correction, sur un numéro réel : 15 demandes de clavier
 * espacées de 3,4 s → `1:200 … 15:200 16:429 {"error":"Trop de tentatives.
 * Réessayez dans 15 minutes.","retryAfter":849}`. Le conseiller pose alors un
 * code : `login-code/set → 200`, code provisoire affiché. Le titulaire essaie
 * AUSSITÔT : `login/keypad → 429`, retryAfter 849. Le code fraîchement dicté
 * était inutilisable quatorze minutes de plus — et le conseiller, le voyant
 * échouer, était poussé à recommencer, ce qui TUE le code déjà dicté.
 *
 * Le seau se remplit vite : client-app/login.html redemande un clavier à
 * l'entrée du panneau, après CHAQUE 401, après chaque 409 « clavier périmé » et
 * à chaque échec de définition de code. N tentatives ratées coûtent N+1
 * claviers, et chaque rechargement de page pendant l'appel téléphonique un de
 * plus.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POURQUOI C'EST SÛR, alors que ce seau ne protège aucun secret
 *
 * La règle de la maison — « on n'efface l'ardoise d'une porte que lorsque le
 * secret qu'elle protège vient d'être REMPLACÉ » — s'applique ici a fortiori :
 * « clavier-connexion » ne garde AUCUN secret. La route ne touche pas la base,
 * rend une disposition pour tout numéro bien formé, existant ou non, en temps
 * constant : elle n'est pas un oracle d'existence, et son plafond ne borne
 * qu'un épuisement mémoire (une disposition retenue deux minutes). Ce qui borne
 * réellement le parcours des 10^6 combinaisons est le plafond de la SOUMISSION
 * — « code-connexion », dix essais par quart d'heure et par numéro —, et il
 * n'est levé, lui, que parce que le code qu'il gardait vient d'être remplacé.
 *
 * ⚠️ À N'APPELER QUE depuis une route de back-office authentifiée qui vient
 * d'écrire un NOUVEAU `loginCodeHash`. Jamais depuis une route anonyme : ce
 * serait rendre à qui connaît un numéro le moyen de se refabriquer des
 * dispositions sans fin.
 *
 * CE QU'ELLE NE FAIT PAS ET NE DOIT PAS FAIRE : toucher la clé `ip:`, qui
 * appartient à une sortie internet partagée et non à ce titulaire —
 * `clesDuNumero` l'exclut par construction. En pratique elle n'efface donc que
 * les clés `ip+id:` : « clavier-connexion » n'a pas de `cleParCompte` (voir sa
 * déclaration, et pourquoi), il n'existe pas de clé `id:` pour elle. C'est bien
 * la clé `ip+id:` — plafond 15 — qui a rendu le 429 mesuré ci-dessus.
 *
 * Rend le nombre de seaux effacés — pour la trace d'audit, jamais pour une
 * réponse rendue à un anonyme.
 */
export function effacerSeauxClavierConnexion(numero: string): number {
  const cles = clesDuNumero(REGLE_CLAVIER, numero);
  for (const cle of cles) seaux.delete(cle);
  return cles.length;
}

/**
 * Délai de suspension restant pour ce numéro, en millisecondes (0 si la
 * connexion n'est pas suspendue). LECTURE SEULE.
 *
 * Les deux portes sont regardées — mot de passe ET code — parce que le titulaire
 * qui appelle ne sait pas laquelle il a saturée : il dit « ça ne veut plus de
 * moi ». Seules les clés `id:` (le compte, toutes adresses confondues) sont
 * lues : ce sont les seules dont la suspension suive le titulaire où qu'il se
 * connecte. Une clé `ip+id:` afficherait « suspendu » au conseiller alors que le
 * titulaire, depuis chez lui, passerait sans encombre.
 *
 * ⚠️ RÉSERVÉ AU BACK-OFFICE AUTHENTIFIÉ. Rendre ce délai à un anonyme ferait de
 * la route un oracle : « ce numéro se fait suspendre, donc il existe » — ce que
 * le 429 uniforme du plugin, lui, ne dit pas.
 */
export function attenteConnexionDuNumero(numero: string): number {
  const now = maintenant();
  let attente = 0;
  for (const regle of [REGLE_PORTE_MOT_DE_PASSE, REGLE_PORTE_CODE]) {
    const cle = `${regle}|id:num:${numero}`;
    const seau = seaux.get(cle);
    if (!seau) continue;
    if (now - seau.debut >= seau.fenetreMs) continue;
    const max = REGLES.find((r) => r.nom === regle);
    if (!max) continue;
    const plafond = max.maxParCompte ?? max.max;
    if (seau.compte < plafond) continue;
    attente = Math.max(attente, seau.debut + seau.fenetreMs - now);
  }
  return attente;
}

// ─────────────────────────────────────────────────────────────────────────────
// Formulation du refus
// ─────────────────────────────────────────────────────────────────────────────

/** « 45 secondes », « 3 minutes », « 1 heure » — jamais « 0 minute » ni « 60 minutes ». */
export function delaiLisible(ms: number): string {
  const secondes = Math.max(1, Math.ceil(ms / 1000));
  if (secondes < 60) return `${secondes} seconde${secondes > 1 ? "s" : ""}`;
  const minutes = Math.ceil(secondes / 60);
  if (minutes < 60) return `${minutes} minute${minutes > 1 ? "s" : ""}`;
  const heures = Math.ceil(minutes / 60);
  return `${heures} heure${heures > 1 ? "s" : ""}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Suivi d'une requête entre le contrôle et la réponse
// ─────────────────────────────────────────────────────────────────────────────

interface Suivi {
  regle: Regle;
  cles: string[];
}

/**
 * Ce qui a été compté pour une requête, retenu jusqu'à sa réponse.
 * Une WeakMap plutôt qu'une propriété posée sur `request` : rien n'est ajouté au
 * type FastifyRequest, donc aucun risque de collision avec un autre plugin, et
 * l'entrée disparaît d'elle-même avec la requête.
 */
const suivis = new WeakMap<FastifyRequest, Suivi>();

/**
 * La réponse traduit-elle un secret erroné ?
 * 400 = corps invalide ou mot de passe actuel faux ; 401 = identifiants faux.
 * 403 (compte suspendu) et 409 (email déjà pris) n'en sont PAS : dans ces cas le
 * secret présenté était le bon, ce n'est pas une tentative de forçage.
 */
function estUnEchecDeSecret(statusCode: number): boolean {
  return statusCode === 400 || statusCode === 401;
}

// ─────────────────────────────────────────────────────────────────────────────
// Plugin
// ─────────────────────────────────────────────────────────────────────────────

/**
 * À enregistrer APRÈS @fastify/rate-limit et AVANT les routes.
 * Le marqueur `skip-override` posé plus bas fait exécuter ce plugin dans le
 * contexte de l'instance racine : sans lui, les crochets ci-dessous resteraient
 * enfermés dans un contexte enfant vide et ne verraient aucune route.
 */
export async function authRateLimitPlugin(app: FastifyInstance) {
  const balayage = setInterval(() => purger(maintenant()), 5 * MINUTE);
  // Un intervalle non déréférencé empêcherait le processus de s'arrêter.
  if (typeof balayage.unref === "function") balayage.unref();
  app.addHook("onClose", async () => {
    clearInterval(balayage);
    seaux.clear();
  });

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    /**
     * MOTIF DE ROUTE, pas URL brute.
     *
     * Fastify route sur le chemin DÉCODÉ ; comparer les règles à `request.url`
     * (le chemin tel qu'écrit par le client) laissait passer n'importe quelle
     * variante pourcent-encodée : `/api/auth/client/%6Cogin` atteignait bien la
     * route de connexion, mais aucune règle ne s'y reconnaissait et le compteur
     * n'était jamais incrémenté — le plafond entier tombait.
     *
     * `routeOptions.url` vaut le motif ENREGISTRÉ ("/api/auth/client/login",
     * "/api/client/transfers/:id/code", "/health"), déjà normalisé et décodé, et
     * insensible à l'encodage de la requête. Il vaut `undefined` sur une requête
     * non routée (404) : le repli sur l'ancienne valeur garde alors le filet.
     */
    const chemin = request.routeOptions?.url ?? ((request.url.split("?")[0] ?? "/") || "/");

    // Sonde de disponibilité de l'hébergeur : jamais limitée, à aucun titre.
    if (chemin === "/health") return;

    const regle = regleDe(request.method, chemin);
    if (!regle) return;

    const now = maintenant();
    const cles = clesDeLaRequete(regle, request);

    // Le seau le plus contraignant décide, et c'est son délai qu'on annonce.
    let attenteMs = 0;
    for (const { cle, max } of cles) {
      const seau = lireSeau(cle, regle.fenetreMs, now);
      if (seau.compte >= max) {
        attenteMs = Math.max(attenteMs, seau.debut + seau.fenetreMs - now);
      }
    }

    if (attenteMs > 0) {
      const secondes = Math.max(1, Math.ceil(attenteMs / 1000));
      request.log.warn(
        { regle: regle.nom, ip: request.ip, chemin },
        "Trop de tentatives sur un chemin sensible : requête refusée"
      );
      return reply
        .code(429)
        .header("Retry-After", String(secondes))
        .header("Cache-Control", "no-store")
        .send({
          // Volontairement sans nombre d'essais restants : ce serait un indicateur
          // de rythme offert à qui essaie de forcer un mot de passe.
          error: `Trop de tentatives. Réessayez dans ${delaiLisible(attenteMs)}.`,
          retryAfter: secondes,
        });
    }

    // Compté à l'entrée : deux requêtes simultanées ne peuvent pas se croiser
    // entre le contrôle et l'incrément. Un succès annulera ce comptage.
    for (const { cle } of cles) {
      lireSeau(cle, regle.fenetreMs, now).compte += 1;
    }
    suivis.set(request, { regle, cles: cles.map((c) => c.cle) });
  });

  app.addHook("onResponse", async (request: FastifyRequest, reply: FastifyReply) => {
    const suivi = suivis.get(request);
    if (!suivi) return;
    suivis.delete(request);

    const { regle, cles } = suivi;
    // Un refus émis par ce plugin ne se compte pas lui-même : sinon la fenêtre
    // se prolongerait à chaque essai et le blocage deviendrait perpétuel.
    if (reply.statusCode === 429) return;

    if (regle.comptage !== "echecs") {
      /**
       * Même sur une règle « tout », une réponse qui ne consomme RIEN et ne
       * juge AUCUN secret est rendue au seau.
       *
       * Le 400 en fait toujours partie : un formulaire mal rempli ne crée pas de
       * compte et n'expédie pas de courriel. Le compter revenait à punir la
       * faute de frappe — deux mots de passe trop courts, et le candidat ne
       * pouvait plus ouvrir de compte pendant une heure entière.
       *
       * Le reste est déclaré PAR RÈGLE (`statutsRendus`), parce qu'un même code
       * HTTP ne dit pas la même chose d'une route à l'autre : le 409 de la
       * connexion par code veut dire « clavier à redemander », celui de
       * l'inscription veut dire « cet email existe » — le premier doit être
       * rendu, le second surtout pas.
       */
      const rendus = regle.statutsRendus ?? STATUTS_RENDUS_PAR_DEFAUT;
      if (rendus.includes(reply.statusCode)) {
        for (const cle of cles) {
          const seau = seaux.get(cle);
          if (seau) seau.compte = Math.max(0, seau.compte - 1);
        }
      }
      return;
    }

    const statut = reply.statusCode;
    for (const cle of cles) {
      const seau = seaux.get(cle);
      if (!seau) continue;
      if (statut < 400) {
        // Succès : l'ardoise est effacée. Un usage normal ne s'épuise jamais.
        seau.compte = 0;
      } else if (!estUnEchecDeSecret(statut)) {
        // Refus pour un autre motif que le secret : on rend l'essai consommé.
        seau.compte = Math.max(0, seau.compte - 1);
      }
    }
  });
}

/**
 * Marqueur d'exception à l'encapsulation, tel que le pose `fastify-plugin`.
 * Il est écrit à la main parce que `fastify-plugin` n'est pas une dépendance
 * DIRECTE du projet : s'appuyer sur une dépendance transitive (tirée par
 * @fastify/rate-limit) casserait au premier `npm install` qui la remonte.
 */
(authRateLimitPlugin as unknown as Record<symbol, boolean>)[Symbol.for("skip-override")] = true;
