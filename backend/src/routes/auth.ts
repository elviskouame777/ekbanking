import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import { hashPassword, signToken, verifyPassword } from "../lib/auth.js";
import { decryptSecret } from "../lib/crypto.js";
import { notify } from "../lib/notifications.js";
import { consommerCodeSecours, verifierCodeTotp } from "../lib/totp.js";
import { signerJetonEnrolement } from "./security.js";
import { emettreEtEnvoyerVerification } from "./verify.js";
import { smtpEstConfigure } from "../lib/mailer.js";
import { notifierTelegram, nomClient } from "../lib/telegram.js";
import {
  formatCustomerNumber,
  generateCustomerNumber,
  normalizeCustomerNumber,
} from "../lib/identifiers.js";

/**
 * Adresse email CANONIQUE : espaces retirés, casse normalisée, AVANT toute
 * validation ou recherche en base.
 *
 * Sans cela, « Marie.Dupont@example.com » et « marie.dupont@example.com » sont
 * deux lignes distinctes pour la contrainte @unique de Postgres (sensible à la
 * casse) alors que ce sont la MÊME boîte mail chez tous les fournisseurs réels :
 * un client pouvait donc s'inscrire — ou basculer son adresse — sur celle d'un
 * autre titulaire, et recevoir son courrier. La base porte désormais un index
 * unique sur lower(email) : cette normalisation est ce qui l'accompagne côté code.
 */
const emailCanonique = z.string().trim().toLowerCase().email();

const registerSchema = z.object({
  email: emailCanonique,
  password: z.string().min(8),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().optional(),
});

/** Connexion de l'ADMINISTRATEUR : elle, reste à l'email (compte interne). */
const loginSchema = z.object({
  email: emailCanonique,
  password: z.string().min(1),
});

/* ═══════════════════════════════════════════════════════════════════════════
   CONNEXION CLIENT : LE NUMÉRO CLIENT, PLUS L'EMAIL

   L'email est la moitié PUBLIQUE du couple identifiant/mot de passe : il est
   imprimé sur les factures, échangé par courrier, revendu dans les fuites des
   autres services, et il désigne le même titulaire partout. En faire
   l'identifiant d'une banque, c'est n'avoir qu'un seul secret réel à deviner.
   Le numéro client, lui, n'existe que chez cette banque.

   Le schéma zod est VOLONTAIREMENT permissif (une chaîne, bornée) : c'est la
   normalisation qui juge la forme, et un numéro mal formé reçoit exactement le
   même refus qu'un numéro inconnu. Un 400 « attendu : 10 chiffres » renseignerait
   sur la forme des identifiants sans rien apporter au client légitime, à qui la
   page rappelle déjà le format.
   ═══════════════════════════════════════════════════════════════════════════ */

const clientLoginSchema = z.object({
  customerNumber: z.string().max(64, "Numéro client invalide"),
  password: z.string().min(1),
});

/**
 * Refus UNIFORME de la connexion client.
 *
 * Le même texte pour « ce numéro n'existe pas » et « mot de passe faux » : sans
 * cela, l'API devient un oracle qui dit lesquels des 9 milliards de numéros
 * correspondent à un vrai titulaire, ce qui est précisément ce que le passage à
 * un identifiant non public cherche à éviter.
 */
const REFUS_CONNEXION = "Numéro client ou mot de passe incorrect";

/**
 * EMPREINTE LEURRE — CE QUI FERME L'ORACLE TEMPOREL DE LA CONNEXION.
 *
 * `!user || !(await verifyPassword(...))` court-circuite : un numéro inconnu ne
 * payait AUCUN bcrypt, un numéro existant en payait un à coût 12. Corps et code
 * HTTP étaient pourtant identiques — mais l'écart de durée (mesuré : ~0,21 s
 * contre ~0,54 s, sans le moindre recouvrement) suffisait à trier, en une seule
 * requête, les numéros qui correspondent à un vrai titulaire. Tout le bénéfice
 * du passage à un identifiant non public tombait avec.
 *
 * On compare donc TOUJOURS, contre cette empreinte quand le dossier n'existe
 * pas. Même coût (12, celui de hashPassword), donc même durée. Le calcul est
 * fait une fois au chargement du module ; le mot de passe leurre n'est jamais
 * comparable à rien de réel puisque personne ne connaît son sel.
 */
const HACHE_LEURRE = bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 12);

/* ═══════════════════════════════════════════════════════════════════════════
   PLAFOND PAR TITULAIRE SUR LE MOT DE PASSE — INDÉPENDANT DE L'ADRESSE IP

   lib/authRateLimit.ts compte par IP (et, depuis le correctif, par couple
   IP + numéro). Cela ne suffit pas : un attaquant qui change d'adresse à chaque
   essai — un carnet de proxys coûte quelques euros — retrouve un seau vierge à
   chaque coup et peut marteler UN compte précis indéfiniment. La seconde étape
   (le code à usage unique) a son compteur par titulaire depuis longtemps ; le
   mot de passe, lui, n'en avait aucun.

   Ce compteur-ci est indexé sur l'identifiant du DOSSIER, toutes adresses
   confondues : dix mots de passe erronés par quart d'heure, point. Il est
   effacé dès qu'un mot de passe correct est présenté — un client légitime qui
   se trompe deux fois puis réussit ne le rencontre jamais.

   Il n'est consommé qu'APRÈS avoir résolu le dossier, et seulement si celui-ci
   existe : un numéro inconnu n'a pas de seau, donc la réponse ne peut pas non
   plus servir d'oracle (« ce numéro se fait verrouiller, donc il existe »).
   Le refus est d'ailleurs le MÊME 401 que d'habitude, pas un 429 : annoncer le
   verrouillage renseignerait sur l'existence du dossier et sur le rythme tenu.

   En mémoire du processus, comme les autres compteurs de la banque (instance
   unique sur Render, cf. lib/authRateLimit.ts).
   ═══════════════════════════════════════════════════════════════════════════ */

const MAX_ECHECS_MDP_PAR_NUMERO = 10;
const FENETRE_ECHECS_MDP_MS = 15 * 60_000;
const TAILLE_MAX_ECHECS_MDP = 10_000;

interface SeauMotDePasse {
  compte: number;
  debut: number;
  /** Le titulaire a-t-il déjà été prévenu pour CETTE fenêtre ? */
  notifie: boolean;
}

/**
 * Seaux indexés sur le NUMÉRO CLIENT — pas sur l'identifiant interne du dossier.
 *
 * C'est ce qui garde le refus muet : un numéro qui ne correspond à personne
 * accumule et se fait suspendre exactement comme un numéro réel, avec le même
 * texte et le même code. Le 429 ne dit donc pas « ce dossier existe ». Indexer
 * sur user.id aurait fait de la suspension elle-même un oracle d'existence.
 */
const echecsMotDePasse = new Map<string, SeauMotDePasse>();

function purgerEchecsMotDePasse(now: number) {
  for (const [cle, seau] of echecsMotDePasse) {
    if (now - seau.debut >= FENETRE_ECHECS_MDP_MS) echecsMotDePasse.delete(cle);
  }
  // Un balayage sur des millions de numéros inventés ne doit pas faire enfler la
  // mémoire du processus : perdre les compteurs vaut mieux que saturer, et les
  // seaux par IP de lib/authRateLimit.ts restent en place.
  if (echecsMotDePasse.size > TAILLE_MAX_ECHECS_MDP) echecsMotDePasse.clear();
}

/** Le seau de la fenêtre en cours, créé au besoin. */
function seauMotDePasse(numero: string, now: number): SeauMotDePasse {
  const existant = echecsMotDePasse.get(numero);
  if (existant && now - existant.debut < FENETRE_ECHECS_MDP_MS) return existant;
  const frais: SeauMotDePasse = { compte: 0, debut: now, notifie: false };
  echecsMotDePasse.set(numero, frais);
  return frais;
}

/** Le numéro est-il suspendu ? Rend le délai restant en ms, 0 sinon. */
function attenteMotDePasse(numero: string): number {
  const now = Date.now();
  const seau = echecsMotDePasse.get(numero);
  if (!seau || now - seau.debut >= FENETRE_ECHECS_MDP_MS) return 0;
  if (seau.compte < MAX_ECHECS_MDP_PAR_NUMERO) return 0;
  return seau.debut + FENETRE_ECHECS_MDP_MS - now;
}

/** Mot de passe erroné : on consomme. Rend true si le plafond vient d'être atteint. */
function compterEchecMotDePasse(numero: string): boolean {
  const now = Date.now();
  if (echecsMotDePasse.size > TAILLE_MAX_ECHECS_MDP) purgerEchecsMotDePasse(now);
  const seau = seauMotDePasse(numero, now);
  seau.compte += 1;
  if (seau.compte >= MAX_ECHECS_MDP_PAR_NUMERO && !seau.notifie) {
    seau.notifie = true;
    return true;
  }
  return false;
}

/** Mot de passe correct : l'ardoise du numéro est effacée. */
function effacerEchecsMotDePasse(numero: string) {
  echecsMotDePasse.delete(numero);
}

/* ═══════════════════════════════════════════════════════════════════════════
   CONNEXION EN DEUX TEMPS QUAND LA DOUBLE AUTHENTIFICATION EST ACTIVE

   Le mot de passe correct ne délivre alors PLUS de session : il délivre un
   « jeton de défi », qui ne donne accès à rien d'autre qu'à la seconde étape.

   Trois propriétés le distinguent d'un jeton de session, et chacune compte :

    • Il ne porte AUCUN rôle. requireClient exige role === "CLIENT" et
      requireAdmin role === "ADMIN" : présenté à n'importe quelle route de
      l'espace client ou du back-office, ce jeton est refusé. Sans cela, un
      mot de passe volé aurait suffi — le second facteur n'aurait rien gardé.
    • Il vit 5 minutes. C'est le temps de lire un code sur son téléphone, pas
      celui de faire tourner un million de codes à 6 chiffres.
    • Il porte un identifiant unique (jti) qui sert de compteur d'essais :
      au 5e code faux, le défi est brûlé et il faut resaisir le mot de passe.
      Un défi de 5 minutes sans compteur, à 300 requêtes par minute, laisse
      essayer 1 500 codes — pour 10^6 possibilités et une fenêtre de tolérance
      de 90 secondes, ce n'est pas une marge confortable, c'est une loterie
      qu'on finit par gagner en rejouant le défi.

   Il porte aussi le tokenVersion vu à l'émission : un changement de mot de
   passe entre les deux étapes invalide le défi comme il invalide les sessions.
   ═══════════════════════════════════════════════════════════════════════════ */

const DUREE_DEFI = "5m";
const MAX_ESSAIS_DEFI = 5;

interface ChargeDefi {
  sub: string;
  /** Marqueur de nature. Sciemment différent de « role » : ce jeton n'en a pas. */
  typ: "2fa";
  /** tokenVersion vu à l'émission. */
  tv: number;
  /** Identifiant du défi, clé du compteur d'essais. */
  jti: string;
}

const defiSchema = z.object({
  challenge: z.string().min(1, "Défi manquant"),
  code: z.string().trim().min(4, "Code requis").max(32, "Code invalide"),
});

/**
 * Compteur d'essais par défi, en mémoire du processus.
 *
 * Une entrée par défi, purgée au-delà de sa durée de vie : la table ne peut pas
 * grossir plus vite que les connexions, et le plafond de /api/auth/ (20 req/min
 * par IP dans server.ts) borne déjà le rythme. Un redémarrage remet les
 * compteurs à zéro — mais il invalide aussi tous les défis en vol, puisqu'ils
 * expirent en 5 minutes.
 */
const essaisParDefi = new Map<string, { compte: number; expire: number }>();

function purgerDefis(now: number) {
  for (const [jti, suivi] of essaisParDefi) {
    if (suivi.expire <= now) essaisParDefi.delete(jti);
  }
}

/** true = il restait un essai (et il vient d'être consommé). */
function consommerEssaiDefi(jti: string): boolean {
  const now = Date.now();
  if (essaisParDefi.size > 10_000) purgerDefis(now);
  const suivi = essaisParDefi.get(jti);
  if (!suivi || suivi.expire <= now) {
    essaisParDefi.set(jti, { compte: 1, expire: now + 6 * 60_000 });
    return true;
  }
  if (suivi.compte >= MAX_ESSAIS_DEFI) return false;
  suivi.compte += 1;
  return true;
}

/** Brûle le défi : approuvé ou épuisé, il ne resservira pas. */
function brulerDefi(jti: string) {
  essaisParDefi.set(jti, { compte: MAX_ESSAIS_DEFI, expire: Date.now() + 6 * 60_000 });
}

/* ═══════════════════════════════════════════════════════════════════════════
   PLAFOND PAR TITULAIRE — CE QUI FERME LA BOUCLE « NOUVEAU DÉFI = 5 ESSAIS »

   Le compteur par défi (ci-dessus) ne coûte rien à qui détient déjà le mot de
   passe : il redemande un défi et repart avec cinq essais neufs. Pire, la règle
   « connexion-client » de lib/authRateLimit.ts compte les ÉCHECS, et la réponse
   twoFactorRequired est un 200 : chaque login remettait donc ce seau à zéro.
   Un attaquant enchaînait « 1 login + 5 codes » indéfiniment.

   Ce compteur-ci est indexé sur le TITULAIRE (defi.sub), toutes émissions de
   défi confondues : dix codes erronés par quart d'heure, point. Au-delà, 429,
   défi brûlé, trace d'audit et notification SECURITY — comme le fait déjà la
   confirmation par QR code. Un client légitime présente un ou deux codes par
   connexion : il ne rencontre jamais ce plafond.

   En mémoire du processus, comme les autres compteurs de la banque (instance
   unique sur Render, cf. lib/authRateLimit.ts).
   ═══════════════════════════════════════════════════════════════════════════ */

const MAX_ECHECS_2FA_PAR_CLIENT = 10;
const FENETRE_ECHECS_2FA_MS = 15 * 60_000;

const echecs2fa = new Map<string, { compte: number; debut: number }>();

/** true = il restait un essai (et il vient d'être consommé). */
function consommerEssai2fa(userId: string): boolean {
  const now = Date.now();
  if (echecs2fa.size > 10_000) {
    for (const [cle, seau] of echecs2fa) {
      if (now - seau.debut >= FENETRE_ECHECS_2FA_MS) echecs2fa.delete(cle);
    }
  }
  const existant = echecs2fa.get(userId);
  const seau =
    existant && now - existant.debut < FENETRE_ECHECS_2FA_MS ? existant : { compte: 0, debut: now };
  echecs2fa.set(userId, seau);
  if (seau.compte >= MAX_ECHECS_2FA_PAR_CLIENT) return false;
  seau.compte += 1;
  return true;
}

/** Connexion aboutie : l'ardoise du titulaire est effacée. */
function effacerEssais2fa(userId: string) {
  echecs2fa.delete(userId);
}

function signerDefi(userId: string, tokenVersion: number): string {
  const charge: ChargeDefi = {
    sub: userId,
    typ: "2fa",
    tv: tokenVersion,
    jti: crypto.randomBytes(16).toString("hex"),
  };
  return jwt.sign(charge, env.jwtSecret, { expiresIn: DUREE_DEFI });
}

/** Relit un défi, ou null s'il est expiré, forgé, ou d'une autre nature. */
function lireDefi(jeton: string): ChargeDefi | null {
  try {
    const charge = jwt.verify(jeton, env.jwtSecret);
    if (typeof charge === "string" || !charge) return null;
    const c = charge as Partial<ChargeDefi>;
    // Un jeton de SESSION présenté ici ne doit pas passer pour un défi : il ne
    // porte pas « typ », et c'est ce contrôle qui l'écarte.
    if (c.typ !== "2fa") return null;
    if (typeof c.sub !== "string" || typeof c.jti !== "string") return null;
    return { sub: c.sub, typ: "2fa", tv: typeof c.tv === "number" ? c.tv : 0, jti: c.jti };
  } catch {
    return null;
  }
}

/**
 * Trace d'un événement de connexion. N'échoue JAMAIS : un journal indisponible
 * ne doit ni refuser une connexion légitime, ni masquer un refus.
 */
async function journaliser(
  app: FastifyInstance,
  userId: string,
  action: string,
  meta?: Record<string, unknown>
) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        action,
        entityType: "User",
        entityId: userId,
        meta: meta as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (err) {
    app.log.error({ err, action, userId }, "Écriture du journal d'audit impossible");
  }
}

export async function authRoutes(app: FastifyInstance) {
  app.post("/api/auth/client/register", async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { email, password, firstName, lastName, phone } = parsed.data;

    // Recherche insensible à la casse : l'email entrant est déjà canonique, mais on
    // se protège aussi d'une éventuelle ligne héritée qui ne le serait pas encore.
    const existing = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) return reply.code(409).send({ error: "Cet email est déjà utilisé" });

    /**
     * NUMÉRO CLIENT ATTRIBUÉ DÈS MAINTENANT — et non à l'approbation du dossier.
     *
     * C'est le seul instant où le demandeur peut l'apprendre : il ne peut pas se
     * connecter pour le lire (c'est justement ce numéro qu'on lui demanderait), et
     * aucun serveur SMTP n'est branché sur cette banque pour le lui écrire.
     * Attribué à l'approbation, il aurait été inconnaissable.
     *
     * Il est renvoyé dans la réponse ci-dessous, que la page affiche en grand.
     */
    const customerNumber = await generateCustomerNumber();

    let user;
    try {
      user = await prisma.user.create({
        data: {
          email,
          customerNumber,
          passwordHash: await hashPassword(password),
          firstName,
          lastName,
          phone,
        },
      });
    } catch (err) {
      // Course entre la vérification et l'écriture : l'index unique sur lower(email) tranche.
      // Le même code P2002 couvre la collision (très improbable) de numéro client :
      // on ne peut pas la distinguer ici sans lire le détail, et dans les deux cas
      // le demandeur doit simplement renvoyer son formulaire.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const cible = (err.meta?.target ?? []) as string[] | string;
        const surLeNumero = Array.isArray(cible)
          ? cible.some((c) => c.includes("customerNumber"))
          : String(cible).includes("customerNumber");
        if (surLeNumero) {
          return reply
            .code(409)
            .send({ error: "Réessayez : impossible d'attribuer un numéro client à cet instant." });
        }
        return reply.code(409).send({ error: "Cet email est déjà utilisé" });
      }
      throw err;
    }

    /**
     * Preuve de possession de l'adresse.
     *
     * L'envoi est « au mieux » : sans serveur SMTP configuré — l'état actuel de
     * la banque — il n'aboutit pas, et ce n'est PAS une erreur d'inscription.
     * Le dossier existe, l'administrateur le voit signalé « email non vérifié »
     * dans sa file et peut lui transmettre le lien par un autre canal.
     */
    await emettreEtEnvoyerVerification(user);

    // Alerte à l'exploitant, sans attendre : Telegram ne retient jamais une
    // inscription. Ni le mot de passe ni le jeton de vérification n'y figurent.
    notifierTelegram("inscription", "Nouvelle demande d'ouverture de compte", [
      { label: "Demandeur", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Numéro client", valeur: formatCustomerNumber(customerNumber) ?? customerNumber },
      { label: "À traiter dans", valeur: "Admin → Clients (file « en attente »)" },
    ]);

    /**
     * Réponse identique pour TOUS les demandeurs — mais pas identique dans tous
     * les états du serveur.
     *
     * Ce qu'il ne faut pas révéler, c'est ce qui distingue UN dossier d'un autre
     * (compte existant ou non, adresse valide ou non) : le libellé ci-dessous n'en
     * dit rien. La présence d'un serveur d'envoi, elle, est un fait GLOBAL,
     * le même pour tout le monde ; l'annoncer ne renseigne sur aucun compte.
     *
     * Tant qu'aucun SMTP n'est branché, promettre un courrier qui ne partira
     * jamais laisse le demandeur surveiller une boîte vide, puis « demander un
     * nouveau lien » qui n'arrivera pas davantage. On lui dit donc la vérité :
     * la confirmation passera par son conseiller.
     */
    return reply.code(201).send({
      message: smtpEstConfigure()
        ? "Inscription reçue. Un email de confirmation vient de vous être envoyé : ouvrez le lien " +
          "qu'il contient pour confirmer votre adresse. Votre compte sera ensuite activé après " +
          "validation par un administrateur."
        : "Inscription reçue. La confirmation de votre adresse vous sera transmise par votre " +
          "conseiller ; votre compte sera activé après validation par un administrateur.",
      userId: user.id,
      status: user.status,
      // ⚠️ Le seul endroit de toute l'application où le demandeur peut lire son
      // numéro sans être connecté. La page d'inscription DOIT l'afficher.
      customerNumber,
      customerNumberFormate: formatCustomerNumber(customerNumber),
    });
  });

  app.post("/api/auth/client/login", async (request, reply) => {
    const parsed = clientLoginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { password } = parsed.data;

    // Espaces et tirets acceptés : le client recopie son numéro tel qu'il l'a noté,
    // ou tel qu'un conseiller vient de le lui dicter. Une forme invalide donne le
    // même refus qu'un numéro inconnu — jamais un indice sur ce qui existe.
    const customerNumber = normalizeCustomerNumber(parsed.data.customerNumber);

    /**
     * PLAFOND PAR NUMÉRO, avant tout le reste. Il ne dépend d'aucune adresse IP :
     * c'est lui, et lui seul, qui tient face à un attaquant qui change de sortie
     * internet à chaque essai. Un numéro mal formé n'a pas de seau — il n'y a
     * rien à protéger derrière, et la réponse reste le refus habituel.
     */
    if (customerNumber) {
      const attente = attenteMotDePasse(customerNumber);
      if (attente > 0) {
        const secondes = Math.max(1, Math.ceil(attente / 1000));
        return reply.code(429).header("Retry-After", String(secondes)).send({
          error:
            "Trop de tentatives de connexion sur ce numéro client. Par sécurité, la connexion " +
            "est suspendue pendant quinze minutes.",
          retryAfter: secondes,
        });
      }
    }

    const user = customerNumber
      ? await prisma.user.findUnique({ where: { customerNumber } })
      : null;

    /**
     * Le bcrypt est TOUJOURS payé, y compris quand le dossier n'existe pas : le
     * `??` fait comparer contre HACHE_LEURRE. Sans cela, le court-circuit du `||`
     * rendait la réponse d'un numéro inconnu deux fois et demie plus rapide que
     * celle d'un numéro réel — une seule requête suffisait alors à dire si un
     * numéro correspond à un titulaire, malgré un corps et un code identiques.
     */
    const motDePasseValide = await verifyPassword(password, user?.passwordHash ?? HACHE_LEURRE);

    if (!user || !motDePasseValide) {
      if (customerNumber) {
        const plafondAtteint = compterEchecMotDePasse(customerNumber);
        // Notifié une seule fois par fenêtre, et seulement si le dossier existe.
        // C'est un canal latéral, invisible dans la réponse : il ne renseigne
        // donc pas l'auteur des tentatives sur l'existence du compte.
        if (plafondAtteint && user) {
          await journaliser(app, user.id, "CLIENT_LOGIN_BLOQUE", { ip: request.ip });
          await notify(
            user.id,
            "SECURITY",
            "Trop de mots de passe erronés",
            "Plusieurs mots de passe erronés viennent d'être saisis pour se connecter à votre " +
              "espace. La connexion à votre numéro client est suspendue pendant quinze minutes. " +
              "Si vous n'êtes pas à l'origine de ces tentatives, quelqu'un cherche peut-être à " +
              "entrer sur votre compte : prévenez votre conseiller.",
            "/app/notifications.html"
          );
          notifierTelegram("securite", "Connexion suspendue : trop de mots de passe erronés", [
            { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
            { label: "Adresse IP", valeur: request.ip },
            { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
            "Dix mots de passe erronés en quinze minutes sur ce numéro client. La connexion est suspendue.",
          ]);
        }
      }
      return reply.code(401).send({ error: REFUS_CONNEXION });
    }

    // Mot de passe correct : l'ardoise du numéro repart de zéro.
    if (customerNumber) effacerEchecsMotDePasse(customerNumber);
    if (user.status !== "ACTIVE") {
      const messages: Record<string, string> = {
        PENDING: "Votre compte est en attente de validation par un administrateur.",
        REJECTED: "Votre demande d'ouverture de compte a été refusée.",
        SUSPENDED: "Votre compte a été suspendu. Contactez le support.",
      };
      return reply.code(403).send({ error: messages[user.status] ?? "Compte inactif" });
    }

    /**
     * SECOND FACTEUR ACTIF — la session se gagne à l'étape suivante.
     */
    if (user.totpEnabledAt !== null) {
      return reply.send({
        twoFactorRequired: true,
        challenge: signerDefi(user.id, user.tokenVersion),
        // Rien d'autre : ni jeton, ni identité. Tant que le second facteur n'est
        // pas présenté, celui qui a le mot de passe n'obtient aucune donnée.
        message: "Saisissez le code à 6 chiffres de votre application d'authentification.",
      });
    }

    /* ═════════════════════════════════════════════════════════════════════════
       SECOND FACTEUR ABSENT → ENRÔLEMENT FORCÉ, PAS DE SESSION

       La double authentification est désormais exigée de tous. Le mot de passe
       seul ne délivre donc plus de session — mais le refuser sèchement
       enfermerait dehors, du jour au lendemain, TOUTE la clientèle existante :
       aucun de ces comptes n'a de second facteur, et il n'y a pas de courrier
       pour le leur demander (aucun SMTP branché sur cette banque).

       On remet donc un JETON D'ENRÔLEMENT — fabriqué par routes/security.ts, qui
       en décrit le contrat — qui n'ouvre QUE la configuration du second facteur.
       C'est /api/client/security/enroll/confirm, et lui seul, qui délivre la
       session, une fois le second facteur réellement posé et les codes de secours
       remis au client.
       ═════════════════════════════════════════════════════════════════════════ */
    await journaliser(app, user.id, "CLIENT_2FA_ENROLLMENT_REQUIRED", { ip: request.ip });
    return reply.send({
      enrollmentRequired: true,
      enrollToken: signerJetonEnrolement(user.id, user.tokenVersion),
      // Le prénom seul : de quoi personnaliser l'écran d'activation sans livrer
      // le dossier à qui n'a présenté qu'un mot de passe.
      prenom: user.firstName,
      message:
        "Votre espace exige désormais une double authentification. Activez-la maintenant : " +
        "c'est l'affaire d'une minute, et elle vous sera demandée à chaque connexion.",
    });
  });

  /**
   * Seconde étape : le défi + un code. La session n'est délivrée qu'ici.
   *
   * Le code accepté est celui de l'application d'authentification, ou l'un des
   * codes de secours — CONSOMMÉ, et la consommation est écrite AVANT que le
   * jeton ne soit émis : deux requêtes simultanées portant le même code de
   * secours ne peuvent pas ouvrir deux sessions.
   */
  app.post("/api/auth/client/login/2fa", async (request, reply) => {
    const parsed = defiSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const defi = lireDefi(parsed.data.challenge);
    // Un défi expiré, forgé ou déjà brûlé donne exactement la même réponse : rien
    // à apprendre sur l'existence du compte visé.
    if (!defi) {
      return reply
        .code(401)
        .send({ error: "Session de connexion expirée. Reprenez depuis votre mot de passe." });
    }

    /**
     * Plafond PAR TITULAIRE, avant tout le reste : c'est lui qui rend inutile la
     * boucle « je redemande un défi, j'ai cinq essais neufs ». Il est consommé
     * ici, puis effacé si la connexion aboutit.
     */
    if (!consommerEssai2fa(defi.sub)) {
      brulerDefi(defi.jti);
      await journaliser(app, defi.sub, "CLIENT_2FA_LOGIN_BLOQUE", { ip: request.ip });
      await notify(
        defi.sub,
        "SECURITY",
        "Trop de codes de connexion erronés",
        "Plusieurs codes de double authentification erronés viennent d'être saisis pour se " +
          "connecter à votre espace. La connexion est suspendue pendant quinze minutes. " +
          "Si vous n'êtes pas à l'origine de ces tentatives, quelqu'un connaît peut-être votre " +
          "mot de passe : changez-le sans attendre et contactez votre conseiller.",
        "/app/notifications.html"
      );
      notifierTelegram("securite", "Connexion suspendue : trop de codes erronés", async () => [
        { label: "Client", valeur: await nomClient(defi.sub) },
        { label: "Adresse IP", valeur: request.ip },
        { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
        "Le second facteur a refusé dix codes en quinze minutes. La connexion est suspendue.",
      ]);
      return reply.code(429).header("Retry-After", "900").send({
        error:
          "Trop de codes erronés. Par sécurité, la connexion est suspendue pendant quinze minutes.",
        retryAfter: 900,
      });
    }

    if (!consommerEssaiDefi(defi.jti)) {
      return reply.code(429).send({
        error: "Trop de codes erronés. Reprenez la connexion depuis votre mot de passe.",
      });
    }

    const user = await prisma.user.findUnique({ where: { id: defi.sub } });
    if (!user || user.status !== "ACTIVE" || user.totpEnabledAt === null) {
      brulerDefi(defi.jti);
      return reply
        .code(401)
        .send({ error: "Session de connexion expirée. Reprenez depuis votre mot de passe." });
    }
    // Mot de passe changé entre les deux étapes : le défi tombe avec les sessions.
    if (defi.tv !== user.tokenVersion) {
      brulerDefi(defi.jti);
      return reply
        .code(401)
        .send({ error: "Session de connexion expirée. Reprenez depuis votre mot de passe." });
    }

    const secret = decryptSecret(user.totpSecretEncrypted);
    const codeValide = secret ? await verifierCodeTotp(secret, parsed.data.code) : false;

    let parCodeDeSecours = false;
    if (!codeValide) {
      const restants = consommerCodeSecours(user.totpBackupCodesHashed, parsed.data.code);
      if (restants === null) {
        // Tracé comme l'est déjà CLIENT_2FA_ENABLE_FAILED dans routes/security.ts :
        // une rafale de codes faux doit être lisible dans le journal.
        await journaliser(app, user.id, "CLIENT_2FA_LOGIN_FAILED", { ip: request.ip });
        return reply.code(401).send({ error: "Code incorrect." });
      }
      // Écrit AVANT d'émettre le jeton : le code est brûlé même si la suite échoue.
      await prisma.user.update({
        where: { id: user.id },
        data: { totpBackupCodesHashed: restants },
      });
      parCodeDeSecours = true;
    }

    // Défi à usage unique : approuvé, il ne resservira pas.
    brulerDefi(defi.jti);
    // Connexion aboutie : le plafond du titulaire repart de zéro.
    effacerEssais2fa(user.id);

    const token = signToken({ sub: user.id, role: "CLIENT", tv: user.tokenVersion });

    if (parCodeDeSecours) {
      // Un code de secours consommé mérite d'être signalé : c'est soit un client
      // qui a perdu son téléphone, soit quelqu'un qui a mis la main sur sa liste.
      await notify(
        user.id,
        "SECURITY",
        "Connexion avec un code de secours",
        "Un de vos codes de secours vient d'être utilisé pour vous connecter ; il est désormais " +
          "inutilisable. Si vous n'êtes pas à l'origine de cette connexion, changez votre mot de " +
          "passe sans attendre et contactez votre conseiller.",
        "/app/profile.html"
      );
    }

    notifierTelegram("connexion_client", "Connexion d'un client", [
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      {
        label: "Second facteur",
        valeur: parCodeDeSecours ? "code de SECOURS consommé" : "code à usage unique validé",
      },
    ]);

    return reply.send({
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        customerNumber: user.customerNumber,
      },
      ...(parCodeDeSecours ? { codeDeSecoursUtilise: true } : {}),
    });
  });

  app.post("/api/auth/admin/login", async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { email, password } = parsed.data;

    // AdminUser n'est pas canonisé en base (l'email vient de SEED_ADMIN_EMAIL, tel
    // qu'écrit par l'exploitant) : la recherche, elle, doit rester insensible à la
    // casse, sinon un email seedé avec une majuscule ne se connecterait plus une
    // fois l'entrée normalisée par le schéma.
    const admin = await prisma.adminUser.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
    });
    if (!admin || !(await verifyPassword(password, admin.passwordHash))) {
      return reply.code(401).send({ error: "Email ou mot de passe incorrect" });
    }

    const token = signToken({ sub: admin.id, role: "ADMIN", adminRole: admin.role });
    notifierTelegram("connexion_admin", "Connexion au back-office", [
      { label: "Administrateur", valeur: admin.name || admin.email },
      { label: "Rôle", valeur: admin.role },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
    ]);
    return reply.send({
      token,
      admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
    });
  });
}
