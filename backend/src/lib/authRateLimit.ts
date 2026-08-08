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
}

const REGLES: Regle[] = [
  {
    nom: "connexion-client",
    methode: "POST",
    chemin: /^\/api\/auth\/client\/login\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "echecs",
    facteurIp: 4,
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
    nom: "connexion-admin",
    methode: "POST",
    chemin: /^\/api\/auth\/admin\/login\/?$/,
    max: 5,
    fenetreMs: QUINZE_MINUTES,
    portee: "anonyme",
    comptage: "echecs",
    facteurIp: 4,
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
 * Assumé : EKBANKING tourne en une seule instance sur Render. Un stockage partagé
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
  if (identifiant) cles.push({ cle: `${regle.nom}|ip+id:${ip}|${identifiant}`, max: regle.max });
  return cles;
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

    const regle = REGLES.find((r) => r.methode === request.method && r.chemin.test(chemin));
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
       * Même sur une règle « tout », un formulaire MAL REMPLI ne coûte rien : ni
       * compte créé, ni courriel expédié. Le compter revenait à punir la faute de
       * frappe — deux mots de passe trop courts, et le candidat ne pouvait plus
       * ouvrir de compte pendant une heure entière, sans aucun recours.
       * Un 400 est donc rendu au seau.
       */
      if (reply.statusCode === 400) {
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
