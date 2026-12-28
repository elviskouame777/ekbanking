import crypto from "node:crypto";
import { adminHorsBanque, banqueDeLHote, clientHorsBanque } from "../lib/banques.js";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { env } from "../lib/env.js";
import {
  clearAuthCookies,
  hashPassword,
  requireClient,
  setAuthCookies,
  signAdminChallenge,
  signToken,
  verifyAdminChallenge,
  verifyPassword,
} from "../lib/auth.js";
import {
  codeEstDansLeNumeroClient,
  codeEstUneDateDeNaissance,
  codeTropDevinable,
} from "../lib/codeSecret.js";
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
import { getSiteSetting } from "../lib/siteConfig.js";
import {
  PAYS,
  SITUATIONS_PRO,
  SITUATIONS_AVEC_PROFESSION,
  TRANCHES_REVENUS,
  OBJETS_COMPTE,
  TYPES_PIECE,
  CODES_SITUATIONS_PRO,
  CODES_REVENUS,
  CODES_OBJETS_COMPTE,
  CODES_TYPES_PIECE,
  estPaysConnu,
  indicatifDuPays,
  normaliserTelephone,
  analyserDateDeNaissance,
  analyserDateExpirationPiece,
} from "../lib/accountOpening.js";
import { LANGUES_SITE } from "../lib/devises.js";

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

/* ═══════════════════════════════════════════════════════════════════════════
   DEMANDE D'OUVERTURE DE COMPTE — CE QU'UNE BANQUE DEMANDE VRAIMENT

   Le formulaire ne demandait que cinq choses : nom, prénom, email, mot de passe
   et un téléphone FACULTATIF sans le moindre contrôle de format. Un dossier
   d'entrée en relation en demande davantage — état civil, adresse, résidence
   fiscale, situation professionnelle, revenus, objet du compte, exposition
   politique, pièce d'identité — et c'est ce que le schéma ci-dessous exige.

   ⚠️ L'OBLIGATION EST ICI, PAS DANS LA COLONNE. Toutes les colonnes
   correspondantes du modèle User sont NULLABLES, et doivent le rester : la table
   est peuplée, et la clientèle antérieure à ce formulaire n'a jamais eu
   l'occasion de renseigner quoi que ce soit. Une contrainte NOT NULL rendrait
   toutes ces lignes invalides d'un coup, bloquerait la migration, et — plus
   grave — sortirait des titulaires existants de leur propre banque. L'exigence
   ne vaut donc que pour les NOUVELLES demandes, et c'est ce schéma qui la porte.

   `.strict()` est délibéré : sans lui, z.object ignore SILENCIEUSEMENT tout
   champ qu'il ne connaît pas. Un champ ajouté au formulaire mais oublié ici
   serait accepté par le serveur, jamais enregistré, et personne ne s'en
   apercevrait avant qu'un conseiller ne cherche une adresse qui n'existe pas.
   Un refus bruyant vaut mieux qu'une donnée perdue en silence.
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * `required_error` et `invalid_type_error` sont posés à CHAQUE champ obligatoire.
 * Sans eux, une clé absente du corps de la requête ressort avec le message par
 * défaut de zod — « Required », en anglais — et c'est cette chaîne-là que le
 * demandeur lit à l'écran. `.min(1, …)` ne couvre QUE le champ présent et vide.
 */
const texteObligatoire = (max: number, message: string) =>
  z
    .string({ required_error: message, invalid_type_error: message })
    .trim()
    .min(1, message)
    .max(max, `Ce champ ne peut pas dépasser ${max} caractères`);

/** Champ facultatif : la chaîne vide vaut « non renseigné », jamais "" en base. */
const texteFacultatif = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Ce champ ne peut pas dépasser ${max} caractères`)
    .optional()
    .transform((v) => (v ? v : undefined));

/** Code ISO 3166-1 alpha-2 présent au référentiel lib/accountOpening.ts. */
const codePays = (message: string) =>
  z
    .string({ required_error: message, invalid_type_error: message })
    .trim()
    .toUpperCase()
    .refine((c) => estPaysConnu(c), message);

/** Code appartenant à l'une des nomenclatures du référentiel. */
const codeParmi = (codes: string[], message: string) =>
  z
    .string({ required_error: message, invalid_type_error: message })
    .trim()
    .refine((v) => codes.includes(v), message);

const registerSchema = z
  .object({
    // ── Identité ────────────────────────────────────────────────────────────
    firstName: texteObligatoire(80, "Le prénom est obligatoire"),
    lastName: texteObligatoire(80, "Le nom est obligatoire"),
    // Validée par analyserDateDeNaissance() dans le superRefine : format réel,
    // date existante (le 31 février n'en est pas une) et majorité.
    birthDate: texteObligatoire(10, "La date de naissance est obligatoire"),
    birthPlace: texteObligatoire(120, "Le lieu de naissance est obligatoire"),
    nationality: codePays("Nationalité inconnue : choisissez un pays dans la liste"),

    // ── Coordonnées ─────────────────────────────────────────────────────────
    email: emailCanonique,
    /**
     * TÉLÉPHONE — DÉSORMAIS OBLIGATOIRE.
     *
     * Le format reste celui, permissif, de la mise à jour du numéro dans
     * l'espace client (routes/profile.ts) : chiffres, +, espaces, points,
     * tirets et parenthèses. Les deux schémas se contredisaient — l'inscription
     * n'imposait RIEN et la modification imposait ce jeu de caractères, si bien
     * qu'un numéro accepté à l'ouverture pouvait être refusé le lendemain.
     * Ce qui est ÉCRIT EN BASE est la forme internationale normalisée
     * (« +2250700112233 »), qui satisfait les deux.
     */
    phoneCountry: codePays("Indicatif téléphonique inconnu : choisissez un pays dans la liste"),
    phone: texteObligatoire(30, "Le numéro de téléphone est obligatoire").regex(
      /^[0-9+().\s-]+$/,
      "Numéro de téléphone invalide : chiffres, +, espaces, points et tirets uniquement"
    ),

    // ── Adresse ─────────────────────────────────────────────────────────────
    addressLine1: texteObligatoire(160, "L'adresse est obligatoire"),
    addressLine2: texteFacultatif(160),
    postalCode: texteObligatoire(20, "Le code postal est obligatoire"),
    city: texteObligatoire(120, "La ville est obligatoire"),
    country: codePays("Pays de résidence inconnu : choisissez un pays dans la liste"),
    taxResidenceCountry: codePays(
      "Pays de résidence fiscale inconnu : choisissez un pays dans la liste"
    ),

    // ── Situation professionnelle et revenus ────────────────────────────────
    employmentStatus: codeParmi(
      CODES_SITUATIONS_PRO,
      "Situation professionnelle inconnue : choisissez une option dans la liste"
    ),
    occupation: texteFacultatif(120),
    employerName: texteFacultatif(160),
    incomeBracket: codeParmi(
      CODES_REVENUS,
      "Tranche de revenus inconnue : choisissez une option dans la liste"
    ),

    // ── Objet du compte et exposition politique ─────────────────────────────
    accountPurpose: codeParmi(
      CODES_OBJETS_COMPTE,
      "Objet du compte inconnu : choisissez une option dans la liste"
    ),
    /**
     * Personne politiquement exposée. Un BOOLÉEN REQUIS, pas un booléen à
     * défaut faux : « non déclaré » et « déclaré non » ne sont pas la même
     * chose, et une case à cocher laissée vide écrirait une déclaration
     * négative que personne n'a faite. Le formulaire pose donc deux boutons
     * radio, sans présélection.
     */
    politicallyExposed: z.boolean({
      required_error: "Indiquez si vous êtes une personne politiquement exposée",
      invalid_type_error: "Indiquez si vous êtes une personne politiquement exposée",
    }),

    // ── Pièce d'identité ────────────────────────────────────────────────────
    idDocumentType: codeParmi(
      CODES_TYPES_PIECE,
      "Type de pièce d'identité inconnu : choisissez une option dans la liste"
    ),
    idDocumentNumber: texteObligatoire(60, "Le numéro de la pièce d'identité est obligatoire"),
    idDocumentCountry: codePays("Pays d'émission inconnu : choisissez un pays dans la liste"),
    // Validée par analyserDateExpirationPiece() : une pièce périmée est refusée.
    idDocumentExpiresAt: texteObligatoire(
      10,
      "La date d'expiration de la pièce d'identité est obligatoire"
    ),

    // ── Sécurité et déclaration ─────────────────────────────────────────────
    password: z
      .string({
        required_error: "Le mot de passe est obligatoire",
        invalid_type_error: "Le mot de passe est obligatoire",
      })
      .min(8, "Le mot de passe doit faire au moins 8 caractères"),
    /**
     * CODE DE CONNEXION À SIX CHIFFRES — choisi ici, à l'ouverture.
     *
     * Le nouveau client ne voit donc JAMAIS l'écran « choisissez votre code » :
     * il arrive avec `loginCodeHash` déjà renseigné, et se connecte dès le
     * premier jour avec son numéro et son code. Ce sont les dossiers ANTÉRIEURS
     * — qui n'ont pas eu ce champ — qui empruntent le parcours de définition
     * après connexion (PUT /api/auth/client/code-connexion).
     *
     * ⚠️ LE MOT DE PASSE RESTE DEMANDÉ. Il n'est plus la porte de connexion,
     * mais il demeure la preuve forte exigée pour changer d'email, poser le code
     * PIN ou enrôler une nouvelle application d'authentification. Un compte créé
     * sans mot de passe serait un compte incapable de faire ces trois choses.
     *
     * ⚠️ POURQUOI PAS LE CLAVIER MÉLANGÉ ICI, alors que la connexion l'impose :
     * le clavier protège la REQUÊTE, et il n'y a rien à protéger de plus dans
     * celle-ci — elle transporte déjà, dans le même corps, le mot de passe, la
     * date de naissance et le numéro de la pièce d'identité. Le mélange n'y
     * ajouterait qu'une complication, pas une garantie. À la CONNEXION, le code
     * est le seul secret du message : c'est là qu'il compte.
     */
    loginCode: z
      .string({
        required_error: "Le code de connexion à 6 chiffres est obligatoire",
        invalid_type_error: "Le code de connexion à 6 chiffres est obligatoire",
      })
      .trim()
      .regex(/^[0-9]{6}$/, "Le code de connexion comporte exactement 6 chiffres"),
    /**
     * Déclaration sur l'honneur d'exactitude. `z.literal(true)` et non
     * `z.boolean()` : un `false` doit être un REFUS, pas une valeur acceptée.
     * L'instant de la déclaration est horodaté en base (User.kycDeclaredAt).
     */
    declarationAccepted: z.literal(true, {
      errorMap: () => ({
        message: "Vous devez certifier l'exactitude des informations déclarées",
      }),
    }),
    /* Pack 12 — Code de parrainage facultatif. 8 caractères alphabetiques
       de l'alphabet restreint (voir lib/epcQr.ts: genererCodeParrainage).
       Toute chaîne qui ne respecte pas ce format est IGNORÉE silencieusement
       pour ne pas bloquer l'inscription : le parrainage est un bonus, pas
       une condition. La résolution du parrain réel se fait POST-validation
       Zod dans la route, car on doit interroger la DB. */
    parrainCode: z
      .string()
      .trim()
      .max(8)
      .regex(/^[2-9BCDFGHJKMNPQRSTVWXYZ]{0,8}$/)
      .optional(),
    /* Langue choisie par le visiteur avant l'inscription. */
    preferredLanguage: z.enum(LANGUES_SITE).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    // Les trois contrôles composés : ils ont besoin de PLUSIEURS champs, ou
    // d'une règle métier (majorité, pièce en cours de validité) que zod seul
    // ne sait pas exprimer. Chaque message est posé sur SON champ, pour que le
    // formulaire puisse désigner précisément ce qui est en cause.

    const naissance = analyserDateDeNaissance(data.birthDate);
    if (!naissance.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["birthDate"],
        message: naissance.message,
      });
    }

    const expiration = analyserDateExpirationPiece(data.idDocumentExpiresAt);
    if (!expiration.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["idDocumentExpiresAt"],
        message: expiration.message,
      });
    }

    const telephone = normaliserTelephone(data.phone, data.phoneCountry);
    if (!telephone.ok) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["phone"], message: telephone.message });
    }

    // La profession n'est exigée que là où elle a une réponse : la demander à un
    // étudiant ou à une personne sans emploi ne produirait qu'un champ rempli
    // d'un point pour passer la validation.
    if (SITUATIONS_AVEC_PROFESSION.has(data.employmentStatus) && !data.occupation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["occupation"],
        message: "Indiquez la profession exercée",
      });
    }

    /**
     * CODE DE CONNEXION PRÉVISIBLE : refusé dès l'ouverture du compte, avec
     * exactement les mêmes contrôles que la définition ultérieure
     * (lib/codeSecret.ts). Un code choisi ici échapperait sinon à la règle, et
     * la banque ouvrirait des comptes en « 123456 » le jour de leur création.
     *
     * La date de naissance est justement saisie dans ce formulaire : c'est le
     * seul endroit où l'on peut la confronter au code avant qu'il ne soit haché.
     * Le contrôle sur le numéro client, lui, ne peut pas se faire ici — il n'est
     * attribué qu'après validation ; il est fait au moment de l'attribution.
     */
    if (
      codeTropDevinable(data.loginCode) ||
      (naissance.ok && codeEstUneDateDeNaissance(data.loginCode, naissance.valeur))
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["loginCode"], message: CODE_TROP_FAIBLE });
    }
    if (data.loginCode === data.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["loginCode"],
        message: "Votre code de connexion doit être différent de votre mot de passe",
      });
    }
  });

/**
 * Erreur de validation SERVIE LISIBLE.
 *
 * `error.flatten()` range les messages de champ dans `fieldErrors` et laisse
 * `formErrors` vide. Or les trois frontends lisent
 * `data.error.formErrors[0] || data.error` (client-app/app.js) : sans ce
 * report, le client voyait « [object Object] » à la place de la raison du
 * refus. On garde la structure complète — le formulaire peut désigner le champ
 * fautif — et on remonte en tête la première phrase de chaque champ.
 */
function erreurValidation(erreur: z.ZodError) {
  const plat = erreur.flatten();
  const parChamp = Object.entries(plat.fieldErrors)
    .map(([champ, messages]) => {
      const premier = Array.isArray(messages) ? messages[0] : undefined;
      return premier ? `${LIBELLES_CHAMPS[champ] ?? champ} : ${premier}` : null;
    })
    .filter((m): m is string => Boolean(m));

  /**
   * Le refus de `.strict()` arrive en anglais (« Unrecognized key(s) in
   * object »), et sans champ auquel se raccrocher. Il ne peut venir que d'un
   * formulaire qui a divergé du serveur, jamais d'une saisie ; on le traduit
   * quand même, parce qu'un demandeur ne doit pas lire de l'anglais technique
   * sur l'écran d'ouverture de compte de sa banque.
   */
  const generaux = plat.formErrors.map((message) =>
    message.startsWith("Unrecognized key")
      ? "Votre formulaire a envoyé des informations que la banque ne reconnaît pas. " +
        "Rechargez la page (Ctrl+F5) et renvoyez votre demande."
      : message
  );

  return { ...plat, formErrors: [...generaux, ...parChamp] };
}

/** Intitulés lisibles des champs, pour que le refus nomme ce qui est en cause. */
const LIBELLES_CHAMPS: Record<string, string> = {
  firstName: "Prénom",
  lastName: "Nom",
  birthDate: "Date de naissance",
  birthPlace: "Lieu de naissance",
  nationality: "Nationalité",
  email: "Email",
  phone: "Téléphone",
  phoneCountry: "Indicatif téléphonique",
  addressLine1: "Adresse",
  addressLine2: "Complément d'adresse",
  postalCode: "Code postal",
  city: "Ville",
  country: "Pays de résidence",
  taxResidenceCountry: "Pays de résidence fiscale",
  employmentStatus: "Situation professionnelle",
  occupation: "Profession",
  employerName: "Employeur",
  incomeBracket: "Revenus annuels",
  accountPurpose: "Objet du compte",
  politicallyExposed: "Personne politiquement exposée",
  idDocumentType: "Type de pièce d'identité",
  idDocumentNumber: "Numéro de la pièce d'identité",
  idDocumentCountry: "Pays d'émission de la pièce",
  idDocumentExpiresAt: "Expiration de la pièce",
  password: "Mot de passe",
  loginCode: "Code de connexion à 6 chiffres",
  declarationAccepted: "Déclaration d'exactitude",
};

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

/**
 * POURQUOI LA CONNEXION EST REFUSÉE, EN CLAIR.
 *
 * Ce message n'est écrit qu'APRÈS que le secret a été vérifié : il ne renseigne
 * donc personne sur l'existence d'un dossier — un numéro inconnu ou un mot de
 * passe faux reçoit REFUS_CONNEXION, jamais ce texte-ci.
 *
 * CLÔTURE. Sans cette entrée, un titulaire dont la relation a été clôturée lisait
 * le repli « Compte inactif » : un message qui ne dit ni ce qui s'est passé, ni
 * quand, ni ce qu'il peut encore obtenir — et qui ressemble à une panne. La
 * clôture ne fait DISPARAÎTRE aucune donnée : relevés, opérations, export de
 * données et pièces du dossier sont conservés par la banque, et le message doit
 * le dire, sinon le titulaire croit ses années d'historique perdues.
 *
 * ⚠️ CE TEXTE PROMET UNE DÉLIVRANCE « SUR DEMANDE » : elle est réellement
 * outillée depuis que la banque édite le relevé et l'export d'un titulaire clos
 * (GET /api/admin/accounts/:id/statement et GET /api/admin/users/:id/export,
 * routes/documents.ts). Avant ces routes, le conseiller à qui le titulaire
 * écrivait n'avait rien à lui envoyer. Ne pas retirer ces routes sans réécrire
 * cette phrase.
 *
 * Aucun contrôle n'est assoupli ici : c'est `status !== "ACTIVE"` qui refuse, et
 * il n'a pas bougé. Seule la phrase change.
 */
function messageCompteInactif(user: { status: string; closedAt?: Date | null }): string {
  if (user.status === "CLOSED") {
    const quand = user.closedAt ? ` le ${user.closedAt.toLocaleDateString("fr-FR")}` : "";
    return (
      `Votre compte a été clôturé${quand}. L'accès à votre espace client est définitivement ` +
      `fermé. Vos relevés, vos opérations, votre export de données personnelles et les pièces ` +
      `de votre dossier n'ont pas été effacés : ils sont conservés par la banque et peuvent ` +
      `vous être délivrés sur demande — contactez votre conseiller aux coordonnées figurant ` +
      `sur le site de la banque.`
    );
  }
  const messages: Record<string, string> = {
    PENDING: "Votre compte est en attente de validation par un administrateur.",
    REJECTED: "Votre demande d'ouverture de compte a été refusée.",
    SUSPENDED: "Votre compte a été suspendu. Contactez le support.",
  };
  return messages[user.status] ?? "Compte inactif";
}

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
   LES DEUX SEULES OUVERTURES SUR CE SEAU DEPUIS L'EXTÉRIEUR DU FICHIER

   Ce compteur est PARTAGÉ par les deux portes du client — le mot de passe et le
   code à six chiffres (voir la route /login/code : « un seau propre au code
   aurait offert 10 essais mot de passe PLUS 10 essais code »). C'est ce partage
   qui rend les deux fonctions ci-dessous nécessaires, et c'est lui qu'il faut
   avoir en tête avant d'y toucher.

   ─────────────────────────────────────────────────────────────────────────────
   CE QUE L'EFFACEMENT COÛTE, PLAFOND PAR PLAFOND — le calcul à refaire si l'un
   des trois chiffres change :

     · porte du MOT DE PASSE  = min(ce seau partagé : 10, « connexion-client » du
       plugin : 5 par compte) = 5. Ce seau n'est donc JAMAIS le plafond qui borne
       le forçage d'un mot de passe : le plugin est plus serré.
     · porte du CODE          = min(ce seau partagé : 10, « code-connexion » du
       plugin : 10 par compte) = 10, et le plugin compte plus large que nous
       (chaque requête, pas seulement les échecs). L'effacer ne relâche donc pas
       davantage le parcours des 10^6 combinaisons : le plafond du plugin, lui,
       n'est pas effacé — adminSecurity.ts ne touche pas « code-connexion ».

   Autrement dit : ce seau n'est le plafond CONTRAIGNANT que dans un seul cas —
   celui où le titulaire a MÉLANGÉ les deux portes (quelques mots de passe, puis
   quelques codes). C'est exactement le titulaire perdu qui finit par appeler, et
   c'est exactement celui que la réinitialisation doit pouvoir faire rentrer.

   ⚠️ NE PAS transformer ces fonctions en « effacer pour un user.id » : le seau
   est indexé sur le NUMÉRO CLIENT, et c'est ce qui garde la suspension muette
   sur l'existence du dossier (un numéro inventé accumule comme un vrai).
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Efface l'ardoise de connexion attachée à ce numéro.
 *
 * ⚠️ À N'APPELER QUE depuis une route de back-office authentifiée qui vient de
 * REMPLACER le secret visé (routes/adminSecurity.ts). Jamais depuis une route
 * anonyme : ce serait donner à qui connaît un numéro le moyen de remettre son
 * propre compteur à zéro, donc de forcer sans plafond.
 */
export function effacerEchecsConnexionPourNumero(numero: string) {
  effacerEchecsMotDePasse(numero);
}

/**
 * Délai de suspension restant pour ce numéro, en millisecondes (0 si aucune).
 * LECTURE SEULE, réservée à l'affichage du back-office authentifié : c'est ce
 * qui permet au conseiller de voir « connexion suspendue jusqu'à … » au lieu de
 * réinitialiser une seconde fois un mot de passe qui, lui, fonctionne.
 */
export function attenteConnexionPourNumero(numero: string): number {
  return attenteMotDePasse(numero);
}

/* ═══════════════════════════════════════════════════════════════════════════
   PLAFOND PAR TITULAIRE SUR LA PORTE DU BACK-OFFICE

   Le même manque que celui corrigé plus haut pour les clients, mais sur le
   compte qui valide les virements et lit les pièces d'identité : ses seaux
   étaient TOUS indexés sur l'IP. Quarante mots de passe erronés depuis quarante
   adresses ne rencontraient pas un seul refus (mesuré), et rien n'était
   journalisé ni signalé. Un carnet de proxys coûte quelques euros ; le seul
   frein réel était la lenteur du hachage.

   Ce compteur-ci est le PENDANT de `echecsMotDePasse` : il PRÉVIENT là où
   lib/authRateLimit.ts se contente de PLAFONNER. Sa clé est l'email SAISI,
   canonisé — jamais l'identifiant en base : un email qui ne correspond à aucun
   administrateur accumule exactement comme un email réel, si bien que le
   comportement du serveur ne dit pas « ce compte existe ».

   Le refus reste le MÊME 401 que d'habitude, pour la même raison : un 429
   distinct renseignerait sur l'existence du compte et sur le rythme tenu. C'est
   la règle « connexion-admin » du plugin qui rend le 429, une fois son propre
   plafond atteint.

   ⚠️ IL NE REMPLACE PAS un second facteur sur le back-office. La machinerie
   TOTP existe déjà (lib/totp.ts) et devrait y être portée : tant qu'elle ne
   l'est pas, un mot de passe administrateur volé ouvre le back-office d'un
   seul coup. Ce compteur borne le FORÇAGE, il ne couvre pas le VOL.
   ═══════════════════════════════════════════════════════════════════════════ */

const MAX_ECHECS_ADMIN = 15;
const FENETRE_ECHECS_ADMIN_MS = 15 * 60_000;
const TAILLE_MAX_ECHECS_ADMIN = 10_000;

const echecsAdmin = new Map<string, SeauMotDePasse>();

/** Échec de connexion admin : on consomme. true = le plafond vient d'être atteint. */
function compterEchecAdmin(email: string): boolean {
  const now = Date.now();
  if (echecsAdmin.size > TAILLE_MAX_ECHECS_ADMIN) {
    for (const [cle, seau] of echecsAdmin) {
      if (now - seau.debut >= FENETRE_ECHECS_ADMIN_MS) echecsAdmin.delete(cle);
    }
    // Même filet que partout ailleurs : perdre les compteurs vaut mieux que
    // saturer la mémoire, et les seaux par IP du plugin restent en place.
    if (echecsAdmin.size > TAILLE_MAX_ECHECS_ADMIN) echecsAdmin.clear();
  }
  const existant = echecsAdmin.get(email);
  const seau =
    existant && now - existant.debut < FENETRE_ECHECS_ADMIN_MS
      ? existant
      : { compte: 0, debut: now, notifie: false };
  echecsAdmin.set(email, seau);
  seau.compte += 1;
  if (seau.compte >= MAX_ECHECS_ADMIN && !seau.notifie) {
    seau.notifie = true;
    return true;
  }
  return false;
}

/** Connexion aboutie : l'ardoise de cet email est effacée. */
function effacerEchecsAdmin(email: string) {
  echecsAdmin.delete(email);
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

/* ═══════════════════════════════════════════════════════════════════════════
   CODE DE CONNEXION À SIX CHIFFRES — LE CLAVIER EST MÉLANGÉ AU SERVEUR

   ─────────────────────────────────────────────────────────────────────────────
   CE QUI EST EN JEU, DIT SANS LE MAQUILLER

   Passer d'un mot de passe alphanumérique à six chiffres fait tomber l'espace
   des possibles d'environ dix mille milliards à UN MILLION. Un million se
   parcourt entièrement. Ce choix n'est tenable qu'adossé à trois garde-fous,
   tous présents et aucun optionnel :

     (a) un plafond PAR COMPTE, indépendant de l'adresse IP — le seau
         `echecsMotDePasse` ci-dessus, PARTAGÉ avec le mot de passe (un seau
         propre au code offrirait 10 essais mot de passe + 10 essais code, soit
         un doublement silencieux du plafond), doublé de la règle
         « code-connexion » de lib/authRateLimit.ts, qui porte désormais une clé
         `id:` sans IP ;
     (b) le refus des codes prévisibles — suites, répétitions, motifs, date de
         naissance du titulaire, tranches de son numéro client (lib/codeSecret.ts) ;
     (c) le SECOND FACTEUR RESTE OBLIGATOIRE. La route ci-dessous reproduit à
         l'identique la fin de /login : statut, twoFactorRequired,
         enrollmentRequired. Rien n'y est allégé au motif que la connexion est
         devenue plus simple — ce serait annuler le bénéfice.

   ─────────────────────────────────────────────────────────────────────────────
   POURQUOI LA DISPOSITION EST TIRÉE AU SERVEUR, ET NON PAR LE NAVIGATEUR

   Un clavier mélangé PAR LE NAVIGATEUR ne protège que du regard par-dessus
   l'épaule : le corps de la requête reste { code: "418302" }. Quiconque lit ce
   corps — extension compromise, proxy d'entreprise qui termine le TLS, XSS sur
   la page, journal de débogage mal configuré — obtient les six vrais chiffres,
   et peut les rejouer.

   Ici, la disposition est tirée au SERVEUR et n'en sort que sous forme de dix
   chiffres à peindre. Le navigateur ne renvoie que les POSITIONS touchées :
   { layoutId, positions: [7,2,9,0,4,1] }. Ces six nombres ne signifient rien
   sans la disposition, qui ne quitte jamais ce processus, ne sert QU'UNE FOIS et
   expire en deux minutes. Une capture du fil n'est donc pas rejouable — ce que
   le mélange navigateur ne peut structurellement pas offrir.

   Trois raisons de retenir cette variante, dont deux propres à ce produit :
     1. cette banque protège déjà le CONTENU de ce qui circule, avec constance
        (empreinte leurre contre l'oracle temporel, défi jamais rangé en
        localStorage ni en URL, empreintes jamais renvoyées). Laisser six
        chiffres traverser le réseau en clair applicatif serait la seule
        exception, et elle porterait sur le secret le plus faible du produit ;
     2. la machinerie existe déjà à l'identique : crypto.randomInt, les Map en
        mémoire à fenêtre et plafond de taille, les jetons courts à charge typée ;
     3. non-rejouabilité réelle : disposition consommée à la première
        soumission, une par tentative, neuve à chaque réaffichage.

   ⚠️ CE QUE CELA NE FAIT PAS, et qu'il ne faut pas vendre au client : cela
   défait la capture de la REQUÊTE, pas la capture de l'ÉCRAN. Un logiciel
   malveillant qui photographie le clavier affiché et les clics retrouve le code.
   Aucune page web ne corrige cela.

   ─────────────────────────────────────────────────────────────────────────────
   LA ROUTE DE PRÉPARATION N'EST PAS UN ORACLE

   Elle ne touche PAS la base : elle rend une disposition pour TOUT numéro bien
   formé, existant ou non, en temps constant. Elle ne consomme pas non plus le
   seau `echecsMotDePasse` — sinon quiconque connaît le numéro d'un client le
   verrouillerait quinze minutes en demandant dix claviers.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Six chiffres. La longueur est ici, pas éparpillée dans les schémas. */
const LONGUEUR_CODE = 6;

/**
 * Deux minutes : le temps de lire un clavier et de taper six chiffres, pas celui
 * de constituer un catalogue de dispositions.
 */
const DUREE_DISPOSITION_MS = 2 * 60_000;

/**
 * Plafond de la table des dispositions.
 *
 * Relevé de 20 000 à 200 000 : une entrée pèse une dizaine de petits nombres et
 * deux chaînes courtes, soit quelques centaines d'octets — 200 000 entrées
 * tiennent dans quelques dizaines de mégaoctets, et elles ne vivent que deux
 * minutes. L'ancien seuil se franchissait en dix-sept secondes depuis une seule
 * machine (mesuré : 26 400 tirages), ce qui n'en faisait pas un filet
 * anti-saturation mais un interrupteur à portée de main.
 *
 * LE CHIFFRE N'EST PAS ARBITRAIRE : il doit dépasser (débit de tirage
 * atteignable) × (durée de vie d'une disposition). Débit mesuré depuis une seule
 * machine : ~1 500 tirages/s ; durée de vie : 120 s. Soit ~180 000 entrées avant
 * qu'une disposition tirée au départ n'expire d'elle-même. À 200 000, aucune
 * disposition VALIDE ne peut être évincée à ce débit : la table se vide d'abord
 * par expiration naturelle. Si le débit atteignable augmentait — machine plus
 * rapide, quota par IP relâché —, ce plafond devrait suivre.
 */
const TAILLE_MAX_DISPOSITIONS = 200_000;

interface Disposition {
  /** Les dix chiffres DANS L'ORDRE D'AFFICHAGE : l'index d'une touche est sa position. */
  chiffres: number[];
  /** Numéro client pour lequel elle a été tirée : elle ne vaut que pour lui. */
  numero: string;
  expire: number;
}

/**
 * Dispositions en vol, en mémoire du processus — comme les compteurs de défis et
 * les seaux de lib/authRateLimit.ts (instance unique assumée). Un redémarrage
 * les perd : le client reçoit alors « clavier expiré » et en obtient un neuf,
 * ce qui est exactement le comportement d'une disposition périmée.
 */
const dispositions = new Map<string, Disposition>();

/**
 * Purge : d'abord les dispositions EXPIRÉES, puis, si la table dépasse encore le
 * plafond, les PLUS ANCIENNES — jamais la table entière.
 *
 * ⚠️ CE QUI ÉTAIT ÉCRIT ICI ÉTAIT FAUX, et le commentaire l'assumait à tort :
 * « le coût pour un client est un clavier à redemander, jamais un refus
 * d'accès ». Un `clear()` emporte les dispositions ENCORE VALIDES, y compris
 * celle qu'un client vient de se faire afficher. Sous afflux soutenu — la route
 * qui alimente cette table ne touche ni la base ni bcrypt, et n'a délibérément
 * aucun plafond par compte — chaque clavier neuf était effacé avant d'avoir pu
 * servir : c'est bien un refus d'accès, pas une gêne. Mesuré : 26 400 tirages
 * en 19 secondes suffisaient à faire répondre 409 à un clavier légitime âgé de
 * moins de deux minutes, là où le témoin répondait normalement.
 *
 * L'éviction par ancienneté rend la propriété que le commentaire promettait :
 * ce qu'on perd, ce sont les dispositions les plus vieilles — donc les plus
 * proches de l'expiration —, et jamais celle que quelqu'un vient d'afficher.
 * Une Map JavaScript conserve l'ordre d'insertion : sa première clé est la plus
 * ancienne, et comme la durée de vie est la même pour toutes, la plus proche de
 * sa fin.
 */
function purgerDispositions(now: number) {
  for (const [id, d] of dispositions) {
    if (d.expire <= now) dispositions.delete(id);
  }
  if (dispositions.size <= TAILLE_MAX_DISPOSITIONS) return;

  // On redescend sous le plafond en retirant par la tête, et on garde une marge
  // (90 %) pour ne pas refaire ce travail à chaque tirage suivant.
  const cible = Math.floor(TAILLE_MAX_DISPOSITIONS * 0.9);
  for (const id of dispositions.keys()) {
    if (dispositions.size <= cible) break;
    dispositions.delete(id);
  }
}

/**
 * Tire une disposition NEUVE : mélange de Fisher-Yates, aléa CRYPTOGRAPHIQUE.
 *
 * crypto.randomInt et non Math.random : une suite prévisible de dispositions
 * permettrait de reconstituer un code à partir de positions capturées.
 */
function tirerDisposition(numero: string): { id: string; chiffres: number[] } {
  const now = Date.now();
  if (dispositions.size > TAILLE_MAX_DISPOSITIONS / 2) purgerDispositions(now);

  const chiffres = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = chiffres.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tampon = chiffres[i]!;
    chiffres[i] = chiffres[j]!;
    chiffres[j] = tampon;
  }

  const id = crypto.randomBytes(16).toString("hex");
  dispositions.set(id, { chiffres, numero, expire: now + DUREE_DISPOSITION_MS });
  return { id, chiffres };
}

/**
 * Traduit des listes de POSITIONS en codes, et BRÛLE la disposition.
 *
 * Elle est retirée de la table dès qu'elle est lue, quel que soit le résultat :
 * une disposition ne sert qu'une fois, un code faux impose donc d'en réafficher
 * une neuve. C'est ce qui rend une capture inexploitable.
 *
 * Plusieurs listes pour une seule disposition : la définition du code demande la
 * saisie ET sa confirmation sur le MÊME clavier affiché, en un seul appel.
 *
 * Rend `null` si la disposition est inconnue, expirée, tirée pour un autre
 * numéro, ou si une position sort du clavier.
 */
function consommerDisposition(id: string, numero: string, listes: number[][]): string[] | null {
  const d = dispositions.get(id);
  if (!d) return null;
  dispositions.delete(id);
  if (d.expire <= Date.now()) return null;
  if (d.numero !== numero) return null;

  const codes: string[] = [];
  for (const positions of listes) {
    if (positions.length !== LONGUEUR_CODE) return null;
    let code = "";
    for (const position of positions) {
      const chiffre = d.chiffres[position];
      if (chiffre === undefined) return null;
      code += String(chiffre);
    }
    codes.push(code);
  }
  return codes;
}

/** Positions touchées : six index de touches, rien d'autre ne circule. */
const positionsSchema = z
  .array(z.number().int().min(0).max(9), { invalid_type_error: "Code invalide" })
  .length(LONGUEUR_CODE, "Votre code comporte 6 chiffres");

const clavierSchema = z.object({
  customerNumber: z.string().max(64, "Numéro client invalide"),
});

const codeLoginSchema = z.object({
  customerNumber: z.string().max(64, "Numéro client invalide"),
  layoutId: z.string().trim().min(1, "Clavier manquant").max(64, "Clavier invalide"),
  positions: positionsSchema,
});

/**
 * Refus UNIFORME de la connexion par code — même rôle que REFUS_CONNEXION pour
 * le mot de passe : « ce numéro n'existe pas », « ce client n'a pas encore de
 * code » et « code faux » reçoivent le MÊME texte et le MÊME code HTTP, après le
 * MÊME bcrypt coût 12. Sans cela, le parcours en deux écrans deviendrait un
 * oracle d'existence — exactement ce que HACHE_LEURRE a été écrit pour fermer.
 */
const REFUS_CODE = "Numéro client ou code incorrect";

/** Le clavier a expiré ou a déjà servi : ce n'est ni un refus, ni un indice. */
const CLAVIER_PERIME =
  "Votre clavier a expiré : par sécurité, une nouvelle disposition est tirée à chaque saisie. " +
  "Un clavier neuf vient d'être préparé, ressaisissez votre code.";

/**
 * Message de refus d'un code trop faible. Il NOMME les familles de codes
 * refusées, sans jamais dire lequel des contrôles a mordu : préciser « c'est
 * votre date de naissance » ou « c'est dans votre numéro client » ferait de ce
 * message une grille de lecture pour qui tâtonne sur le compte d'un autre.
 */
const CODE_TROP_FAIBLE =
  "Ce code est trop facile à deviner. Évitez les suites (123456), les chiffres identiques " +
  "(000000), les motifs répétés (121212), votre date de naissance et les chiffres de votre " +
  "numéro client.";

/* ═══════════════════════════════════════════════════════════════════════════
   FREINAGE DE LA DÉFINITION DU CODE — au nom du titulaire

   Cette route éprouve le MOT DE PASSE avec un jeton déjà en main. Même
   raisonnement que routes/security.ts : cinq tentatives par quart d'heure et par
   titulaire, effacées dès qu'une définition aboutit.
   ═══════════════════════════════════════════════════════════════════════════ */

const MAX_ESSAIS_DEFINITION = 5;
const essaisDefinition = new Map<string, { compte: number; debut: number }>();

function consommerEssaiDefinition(userId: string): boolean {
  const now = Date.now();
  if (essaisDefinition.size > 10_000) {
    for (const [cle, seau] of essaisDefinition) {
      if (now - seau.debut >= FENETRE_ECHECS_MDP_MS) essaisDefinition.delete(cle);
    }
  }
  const existant = essaisDefinition.get(userId);
  const seau =
    existant && now - existant.debut < FENETRE_ECHECS_MDP_MS ? existant : { compte: 0, debut: now };
  essaisDefinition.set(userId, seau);
  if (seau.compte >= MAX_ESSAIS_DEFINITION) return false;
  seau.compte += 1;
  return true;
}

function effacerEssaisDefinition(userId: string) {
  essaisDefinition.delete(userId);
}

/**
 * Trace d'un événement de connexion. N'échoue JAMAIS : un journal indisponible
 * ne doit ni refuser une connexion légitime, ni masquer un refus.
 */
async function journaliser(
  app: FastifyInstance,
  userId: string,
  action: string,
  meta?: Record<string, unknown>,
  /* « AdminUser » pour les traces de la porte du back-office : l'identifiant
     n'y désigne pas un client, et un journal qui prétendrait le contraire
     enverrait le lecteur chercher une fiche client qui n'existe pas. */
  entityType: "User" | "AdminUser" = "User"
) {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        action,
        entityType,
        entityId: userId,
        meta: meta as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (err) {
    app.log.error({ err, action, userId }, "Écriture du journal d'audit impossible");
  }
}

export async function authRoutes(app: FastifyInstance) {
  /* ═════════════════════════════════════════════════════════════════════════
     RÉFÉRENTIEL DU FORMULAIRE D'OUVERTURE — PUBLIC, SANS AUTHENTIFICATION

     Le formulaire d'inscription est rempli par quelqu'un qui n'a, par
     définition, aucun compte : cette route ne peut pas être protégée. Elle ne
     divulgue rien — des listes de pays et des nomenclatures écrites dans le
     code, plus le pays retenu par l'administration, qui est déjà lisible sur
     tout IBAN émis par la banque.

     POURQUOI LE SERVEUR SERT CES LISTES plutôt que le formulaire les écrire :
     ce sont EXACTEMENT les valeurs que le schéma zod ci-dessus accepte. Recopiées
     dans la page, elles dériveraient au premier ajout — le client choisirait une
     option que le serveur refuse, sans comprendre pourquoi.

     ─────────────────────────────────────────────────────────────────────────
     L'INDICATIF PAR DÉFAUT SUIT `ibanCountry`, LE PAYS CHOISI PAR L'ADMIN
     ─────────────────────────────────────────────────────────────────────────
     C'est le seul pays que l'administration désigne aujourd'hui (écran
     « Site web »), et il commande déjà la fabrication des IBAN. Le déduire ici
     évite une seconde colonne à tenir à jour, et surtout évite le cas où les
     deux réglages divergent sans que personne ne s'en aperçoive.

     Le couplage reste BORNÉ, et c'est ce qui le rend acceptable : cet indicatif
     n'est qu'une PRÉSÉLECTION dans une liste de plus de cent pays, que le
     demandeur change d'un clic. Il ne réécrit aucun numéro déjà enregistré, et
     changer `ibanCountry` ne touche donc rien d'autre que la ligne surlignée à
     l'ouverture du formulaire.

     Si un jour la banque émet des IBAN d'un pays et ouvre des comptes à des
     résidents d'un autre — c'est le seul cas où les deux se séparent —, il
     faudra une colonne `defaultPhoneCountry` sur SiteSetting, initialisée
     depuis `ibanCountry`. Tant que ce cas n'existe pas, l'ajouter serait un
     réglage de plus à maintenir pour une valeur toujours identique.
     ═════════════════════════════════════════════════════════════════════════ */
  app.get("/api/auth/register-options", async (_request, reply) => {
    let paysDefaut = "FR";
    try {
      const setting = await getSiteSetting();
      // Le référentiel des pays est plus large que celui des IBAN : si jamais un
      // code d'IBAN n'y figurait pas, on retombe sur FR plutôt que de servir un
      // indicatif nul que le formulaire ne saurait pas présélectionner.
      if (setting.ibanCountry && estPaysConnu(setting.ibanCountry)) {
        paysDefaut = setting.ibanCountry;
      }
    } catch (err) {
      // Configuration illisible : le formulaire doit rester utilisable. Le
      // demandeur choisira son indicatif lui-même, ce qu'il peut faire de toute
      // façon — une liste déroulante mal présélectionnée n'empêche personne de
      // s'inscrire, une page en erreur oui.
      app.log.error({ err }, "Réglages du site illisibles pour le formulaire d'inscription");
    }

    reply.header("Cache-Control", "no-cache");
    return {
      phoneCountryDefaut: paysDefaut,
      indicatifDefaut: indicatifDuPays(paysDefaut),
      pays: PAYS,
      situationsPro: SITUATIONS_PRO,
      situationsAvecProfession: [...SITUATIONS_AVEC_PROFESSION],
      revenus: TRANCHES_REVENUS,
      objetsCompte: OBJETS_COMPTE,
      typesPiece: TYPES_PIECE,
    };
  });

  app.post("/api/auth/client/register", async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: erreurValidation(parsed.error) });
    const { email, password, firstName, lastName } = parsed.data;

    /**
     * Les trois valeurs COMPOSÉES sont recalculées ici à partir des mêmes
     * fonctions que le schéma : elles ne peuvent plus échouer (le superRefine
     * vient de le vérifier), mais le typage l'ignore et ce garde-fou est ce qui
     * l'honore. S'il se déclenchait un jour, ce serait le signe que le schéma
     * et le traitement ont divergé — un 400 vaut mieux qu'une date invalide
     * écrite en base.
     */
    const naissance = analyserDateDeNaissance(parsed.data.birthDate);
    const expirationPiece = analyserDateExpirationPiece(parsed.data.idDocumentExpiresAt);
    const telephone = normaliserTelephone(parsed.data.phone, parsed.data.phoneCountry);
    if (!naissance.ok || !expirationPiece.ok || !telephone.ok) {
      return reply.code(400).send({
        error:
          (!naissance.ok && naissance.message) ||
          (!expirationPiece.ok && expirationPiece.message) ||
          (!telephone.ok && telephone.message) ||
          "Demande incomplète.",
      });
    }
    // Forme internationale (« +2250700112233 ») : une seule écriture en base,
    // comparable et appelable, quelle que soit la façon dont le client l'a tapée.
    const phone = telephone.valeur;

    /* Inscrit sur l'adresse d'une banque affiliée : le dossier est le sien. */
    const banque = await banqueDeLHote(request.headers.host);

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
     *
     * ⚠️ ON ÉVITE QU'IL CONTIENNE LE CODE DE CONNEXION. Le numéro et le code
     * sont saisis sur deux écrans voisins, notés sur le même papier et dictés
     * par le même conseiller : un numéro dont une tranche de six chiffres serait
     * exactement le code ferait des deux facteurs un seul. C'est la BANQUE qui
     * tire le numéro — elle peut donc en tirer un autre, ce qui est infiniment
     * plus courtois que de refuser le code du demandeur. Le cas est rarissime
     * (cinq fenêtres sur dix chiffres, soit ~5 chances sur un million) ; la
     * boucle est bornée et retombe sur le dernier tirage plutôt que d'échouer.
     */
    let customerNumber = await generateCustomerNumber();
    for (let essai = 0; essai < 5; essai += 1) {
      if (!codeEstDansLeNumeroClient(parsed.data.loginCode, customerNumber)) break;
      customerNumber = await generateCustomerNumber();
    }

    /* Pack 12 — Parrainage.
       Si un code est présent et correspond à un titulaire existant, on
       mémorise son id dans referredByUserId. La prime sera créditée par
       le ticker demarrerSchedulerParrainage dès que CE NOUVEAU filleul
       aura émis son 1er virement COMPLETED. Si le code est inconnu, on
       ignore silencieusement : refuser une inscription à cause d'un code
       parrain erroné serait disproportionné. */
    let referredByUserId: string | null = null;
    if (parsed.data.parrainCode && parsed.data.parrainCode.length === 8) {
      const parrain = await prisma.user.findUnique({
        where: { referralCode: parsed.data.parrainCode },
        select: { id: true },
      });
      if (parrain) referredByUserId = parrain.id;
    }

    let user;
    try {
      user = await prisma.user.create({
        data: {
          email,
          customerNumber,
          bankId: banque?.id ?? null,
          referredByUserId, // Pack 12 — null si pas de parrain valide
          preferredLanguage: parsed.data.preferredLanguage ?? null,
          passwordHash: await hashPassword(password),
          /* Empreinte bcrypt coût 12, comme le mot de passe : le code n'est
             jamais stocké en clair, jamais journalisé, jamais renvoyé — pas
             même dans la réponse qui affiche le numéro client. */
          loginCodeHash: await hashPassword(parsed.data.loginCode),
          loginCodeUpdatedAt: new Date(),
          firstName,
          lastName,
          phone,

          /* ── DOSSIER D'OUVERTURE ──────────────────────────────────────────
             Toutes ces colonnes sont nullables au schéma (la clientèle
             existante ne les a pas) ; elles sont pourtant TOUTES renseignées
             ici, parce que le schéma zod vient de les exiger. Les nomenclatures
             sont stockées en CODE (« salarie », « rev_2 », « CI »), jamais en
             libellé : un libellé se réécrit sans changer le sens des dossiers
             déjà enregistrés. */
          /* Le pays RETENU par la normalisation, jamais celui de la liste :
             quand le demandeur tape « +225 07 … » avec « France » sélectionné,
             c'est le numéro qui fait foi. Écrire le code de la liste produisait
             une ligne qui se contredisait — numéro ivoirien, « indicatif choisi :
             France » — et la fiche du back-office l'affichait telle quelle. */
          phoneCountry: telephone.paysRetenu,
          birthDate: naissance.valeur,
          birthPlace: parsed.data.birthPlace,
          nationality: parsed.data.nationality,

          addressLine1: parsed.data.addressLine1,
          addressLine2: parsed.data.addressLine2 ?? null,
          postalCode: parsed.data.postalCode,
          city: parsed.data.city,
          country: parsed.data.country,
          taxResidenceCountry: parsed.data.taxResidenceCountry,

          employmentStatus: parsed.data.employmentStatus,
          occupation: parsed.data.occupation ?? null,
          employerName: parsed.data.employerName ?? null,
          incomeBracket: parsed.data.incomeBracket,

          accountPurpose: parsed.data.accountPurpose,
          politicallyExposed: parsed.data.politicallyExposed,

          idDocumentType: parsed.data.idDocumentType,
          idDocumentNumber: parsed.data.idDocumentNumber,
          idDocumentCountry: parsed.data.idDocumentCountry,
          idDocumentExpiresAt: expirationPiece.valeur,

          // Horodatage de la déclaration sur l'honneur, cochée à l'instant.
          // C'est aussi ce qui distingue un dossier RENSEIGNÉ d'un dossier
          // jamais rempli : sans lui, la fiche d'un ancien client et celle d'un
          // nouveau se ressembleraient dans le back-office.
          kycDeclaredAt: new Date(),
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
      // Le téléphone est désormais obligatoire : c'est par lui que le conseiller
      // rappelle un dossier incomplet. Rien de plus n'est envoyé — ni date de
      // naissance, ni adresse, ni pièce d'identité : Telegram est un canal
      // tiers, il n'a pas à porter le dossier d'entrée en relation.
      { label: "Téléphone", valeur: user.phone ?? "—" },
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

  /* ═════════════════════════════════════════════════════════════════════════
     TITULAIRE DISPENSÉ DE SECOND FACTEUR — LA SESSION EST DÉLIVRÉE ICI

     Une SEULE fonction, appelée par les DEUX portes (mot de passe et code à six
     chiffres), et jamais recopiée : c'est le seul endroit du produit où une
     session de client naît sans second facteur. Un lecteur qui cherche « où
     peut-on entrer sans application d'authentification ? » doit tomber sur ce
     bloc, et sur lui seul.

     ─────────────────────────────────────────────────────────────────────────
     OÙ ELLE EST APPELÉE, ET POURQUOI PAS AILLEURS

     STRICTEMENT à l'endroit où l'enrôlement forcé était renvoyé — donc APRÈS le
     test `totpEnabledAt !== null`, jamais avant. L'ordre n'est pas un détail de
     style, il porte la réversibilité :

       · lue APRÈS : un titulaire qui a RÉARMÉ son application repasse par le
         défi, sa dispense dort et ne sert à rien tant qu'il a un second
         facteur. Son geste a donc un effet réel ;
       · lue AVANT : on court-circuiterait en silence l'application d'un
         titulaire qui vient de la poser. Sa « réversibilité » serait un
         mensonge — il aurait beau enrôler, la connexion l'ignorerait.

     (Le cas « dispensé ET second facteur actif » n'existe d'ailleurs pas
     durablement : routes/security.ts ÉTEINT la dispense dans la même écriture
     que l'activation. Ce paragraphe décrit l'invariant, pas une acrobatie.)

     ─────────────────────────────────────────────────────────────────────────
     CE QUI N'EST PAS ALLÉGÉ AU PASSAGE, ET QUI DEVIENT LE SEUL REMPART

     Tout ce qui précède l'appel est intact : plafond par NUMÉRO indépendant de
     l'adresse IP (5 essais mot de passe puis 429, quelle que soit la sortie
     internet), bcrypt toujours payé contre HACHE_LEURRE, porte du mot de passe
     fermée dès qu'un code existe, `status !== "ACTIVE"` refusé, refus 401
     uniforme. Cette fonction n'efface AUCUNE ardoise de tentatives : elle ne
     remplace aucun secret de premier facteur, il n'y a donc rien à remettre à
     zéro. C'est désormais ce plafond, et lui seul, qui borne le parcours du
     million de combinaisons d'un code à six chiffres.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI L'ALLÈGEMENT EST DÉFENDABLE ICI — à lire avant de crier à l'oubli

     Ce n'est pas une facilité laissée en place : c'est un choix, borné par
     trois propriétés que cette banque a et qu'une banque ordinaire n'a pas.
       1. AUCUN EURO NE BOUGE SANS VALIDATION MANUELLE d'un administrateur. Le
          client DEMANDE un virement, la banque le DÉCIDE. Une session volée ne
          déplace pas d'argent toute seule.
       2. UN BÉNÉFICIAIRE NOUVELLEMENT AJOUTÉ EST GELÉ 24 H — le temps qu'un
          humain voie passer la demande, et que le titulaire lise sa notification.
       3. LE PLAFOND DE TENTATIVES EST POSÉ PAR COMPTE, pas par adresse IP
          (lib/authRateLimit.ts). Une rotation de proxys ne l'élargit pas, et
          chaque fenêtre saturée NOTIFIE le titulaire.
     Le jour où l'un de ces trois piliers tombe, cette fonction doit tomber avec
     lui. Ce qui reste ouvert, et qu'il faut savoir : le PIN de qrLogin.ts
     approuve un second appareil depuis une session déjà ouverte — pour un
     titulaire dispensé, la chaîne complète devient « six chiffres → session →
     PIN ». Le PIN garde ses propres plafonds ; il n'ouvre pas de session à lui
     seul.
     ═════════════════════════════════════════════════════════════════════════ */
  async function sessionDeTitulaireDispense(
    user: {
      id: string;
      email: string;
      firstName: string;
      lastName: string;
      customerNumber: string | null;
      tokenVersion: number;
    },
    request: { ip: string },
    porte: "mot de passe" | "code à 6 chiffres",
    reply: import("fastify").FastifyReply
  ) {
    // Tracé comme l'est l'enrôlement forcé qu'il remplace : une connexion sans
    // second facteur doit être RELISIBLE dans le journal, jamais silencieuse.
    await journaliser(app, user.id, "CLIENT_LOGIN_SANS_2FA_DISPENSE", { ip: request.ip, porte });

    notifierTelegram("connexion_client", "Connexion d'un client (dispensé de second facteur)", [
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      { label: "Premier facteur", valeur: porte },
      "Ce compte est DISPENSÉ de double authentification par décision de la banque : la connexion " +
        "n'a demandé qu'un seul secret.",
    ]);

    /* Audit : session posée dans un cookie HttpOnly + cookie CSRF
       double-submit (voir lib/auth.ts). On garde `token` dans le body
       pour les clients non encore migrés — à retirer au prochain cycle. */
    const monoFacteurToken = signToken({ sub: user.id, role: "CLIENT", tv: user.tokenVersion });
    setAuthCookies(reply, monoFacteurToken);
    return {
      token: monoFacteurToken,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        customerNumber: user.customerNumber,
      },
      /** Lu par la page de profil pour proposer l'activation, jamais par la connexion. */
      dispenseDeDeuxiemeFacteur: true,
    };
  }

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
        return reply
          .code(429)
          .header("Retry-After", String(secondes))
          .send({
            error:
              "Trop de tentatives de connexion sur ce numéro client. Par sécurité, la connexion " +
              "est suspendue pendant quinze minutes.",
            retryAfter: secondes,
          });
      }
    }

    const trouve = customerNumber
      ? await prisma.user.findUnique({ where: { customerNumber } })
      : null;
    /* Client d'une autre banque : même refus, au même coût, qu'un numéro inconnu. */
    const banque = await banqueDeLHote(request.headers.host);
    const user = trouve && !clientHorsBanque(banque, trouve) ? trouve : null;

    /**
     * Le bcrypt est TOUJOURS payé, y compris quand le dossier n'existe pas : le
     * `??` fait comparer contre HACHE_LEURRE. Sans cela, le court-circuit du `||`
     * rendait la réponse d'un numéro inconnu deux fois et demie plus rapide que
     * celle d'un numéro réel — une seule requête suffisait alors à dire si un
     * numéro correspond à un titulaire, malgré un corps et un code identiques.
     */
    const motDePasseValide = await verifyPassword(password, user?.passwordHash ?? HACHE_LEURRE);

    /* ═══════════════════════════════════════════════════════════════════════
       LE MOT DE PASSE N'EST PLUS UNE PORTE. POUR PERSONNE, ET PLUS SEULEMENT
       « DÈS QU'UN CODE EXISTE ».

       ─────────────────────────────────────────────────────────────────────────
       CE QUI ÉTAIT ÉCRIT ICI, ET LE DÉFAUT MESURÉ QUE ÇA LAISSAIT

       Cette ligne valait `!user?.loginCodeHash` : le mot de passe cessait d'être
       une porte dès qu'un code existait, et restait une porte pour tous les
       autres. C'était juste tant que l'écran de connexion offrait le mot de
       passe. Il ne l'offre plus — client-app/login.html ne présente que le code
       à six chiffres — et le commentaire qui vivait ici en tirait la conclusion
       que « ce qui n'a pas de formulaire n'existe pas pour un titulaire ».

       La fiche du conseiller, elle, l'avait pris au mot : elle publie
       `porteDeConnexion: false` « quel que soit le dossier » et affiche « ⛔ Ce
       client NE PEUT PAS SE CONNECTER » sur tout dossier sans code
       (routes/adminSecurity.ts). Le serveur la contredisait. MESURÉ, sur un
       dossier ACTIVE sans code, mot de passe connu : fiche →
       `{"connexionPossible":false,"motDePasse":{"porteDeConnexion":false}}` ; au
       même instant, sur le même dossier, POST /api/auth/client/login → `200`
       avec un jeton d'enrôlement, puis enroll/start + enroll/confirm → `200`
       avec un jeton de session, puis GET /api/client/profile → `200`. Session
       pleinement utilisable par la porte que la fiche déclarait fermée
       « jamais ». Conséquence concrète et non théorique : un conseiller qui lit
       cette fiche ne traite pas un mot de passe compromis comme une urgence.

       ─────────────────────────────────────────────────────────────────────────
       ON FERME RÉELLEMENT, ET C'EST LE SENS SÛR DES DEUX

       Republier la vérité (`porteDeConnexion: !loginCodeHash`) aurait remis à
       l'écran du conseiller une phrase — « ce client entre avec son mot de
       passe » — que RIEN dans le produit ne lui permet de mettre en pratique :
       aucun formulaire ne la présente au titulaire, et les notifications que la
       banque envoie déjà (« ⚠️ Il ne vous CONNECTE pas », password/reset) la
       démentent. On aurait rétabli la cohérence du dire au prix d'un conseil
       inapplicable.

       CE QUE CETTE FERMETURE N'ENFERME PAS — l'énumération est le seul argument
       qui compte, et elle se lit avec le tableau des états de
       routes/adminSecurity.ts (M = mot de passe connu, C = code posé, F = second
       facteur actif) :

         · C ✓ (lignes 3 à 6) : rien ne change, absolument rien. Pour ces
           dossiers `porteMotDePasseOuverte` valait DÉJÀ false, le refus était
           déjà le 401 uniforme, et ils entrent par leur code comme avant —
           dispensés de second facteur ou non, la dispense étant lue plus bas,
           après le premier facteur, sur les deux portes à l'identique ;
         · C ✗ (lignes 1, 2, 7, 8) : ces titulaires étaient DÉJÀ dehors du point
           de vue du produit — aucun écran ne leur présente de mot de passe. Ce
           que cette ligne retire n'est pas une porte, c'est une requête HTTP à
           forger. Leur recours ne change pas d'un iota : c'est
           POST /api/admin/users/:id/security/login-code/set, qui leur pose un
           code provisoire, lève l'ardoise de tentatives des DEUX requêtes de la
           porte du code, et que le conseiller leur dicte.

       ⚠️ CETTE FERMETURE N'EST TENABLE QUE PARCE QUE PLUS AUCUN DOSSIER NE NAÎT
       SANS CODE. C'est la condition, et elle est livrée dans le même
       déploiement : POST /api/admin/users/:id/approve (routes/admin.ts) pose
       désormais un code provisoire dans la MÊME transaction que le passage à
       ACTIVE. Sans ce correctif-là, fermer ici mettrait dehors, pour toujours et
       sans même un recours en back-office, chaque dossier approuvé. Qui
       toucherait à l'un des deux doit rouvrir l'autre.

       ─────────────────────────────────────────────────────────────────────────
       CE QUI N'EST PAS AFFAIBLI, ET CE QUI N'EST PAS SUPPRIMÉ

       Le REFUS RESTE STRICTEMENT UNIFORME : même 401, même texte, pour un numéro
       inconnu, un mot de passe faux ou un mot de passe juste — et le bcrypt coût
       12 a déjà été payé au-dessus contre HACHE_LEURRE, y compris quand le
       dossier n'existe pas. Le TEMPS ne trahit donc rien de plus qu'avant : la
       constante `false` est évaluée après le bcrypt, elle ne court-circuite
       rien. Répondre « ce compte utilise un code » aurait fait de cette route un
       oracle d'existence ; on ne répond rien de tel.

       La ROUTE n'est pas supprimée. La supprimer ne fermerait rien de plus — elle
       ne peut plus aboutir — et ferait perdre le seul chemin de reprise si le
       clavier mélangé devait un jour être retiré du produit ; un 404 se lirait
       en outre comme une panne pour un client resté sur un onglet ancien.

       Le MOT DE PASSE ne disparaît ni de la base ni du produit : il reste la
       preuve forte exigée par profile.ts (changer d'email, changer son mot de
       passe), par security.ts (poser le PIN, enrôler une application, régénérer
       les codes de secours) et par la définition du code plus bas. Seule sa
       PORTE DE CONNEXION est fermée, et elle l'est maintenant pour de bon.
       ═══════════════════════════════════════════════════════════════════════ */
    const porteMotDePasseOuverte = false;

    if (!user || !motDePasseValide || !porteMotDePasseOuverte) {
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
      // Le contrôle n'a pas changé : `status !== "ACTIVE"` refuse toujours tout.
      // Seule la PHRASE est confiée à messageCompteInactif (voir son en-tête),
      // pour qu'un titulaire clôturé lise sa date de clôture et la marche à
      // suivre au lieu du repli muet « Compte inactif ».
      return reply.code(403).send({ error: messageCompteInactif(user) });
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

    /* ─────────────────────────────────────────────────────────────────────────
       DISPENSÉ PAR LA BANQUE → SESSION IMMÉDIATE

       Posé ICI, entre le second facteur actif (au-dessus) et l'enrôlement forcé
       (en dessous) : c'est la seule position qui distingue « pas ENCORE enrôlé »
       de « DISPENSÉ ». Les deux ont `totpEnabledAt` à null ; sans cette ligne,
       la banque n'aurait aucun moyen d'exprimer la différence, et un titulaire
       dispensé se verrait renvoyer indéfiniment vers l'enrôlement qu'on vient
       précisément de lui épargner. Voir sessionDeTitulaireDispense ci-dessus
       pour ce que cet allègement coûte, et pourquoi il tient debout ici.
       ───────────────────────────────────────────────────────────────────────── */
    if (user.totpExemptedAt !== null) {
      return reply.send(await sessionDeTitulaireDispense(user, request, "mot de passe", reply));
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
    setAuthCookies(reply, token);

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

  /* ═════════════════════════════════════════════════════════════════════════
     ÉTAPE INTERMÉDIAIRE : LA DISPOSITION DU CLAVIER

     Le client a saisi son numéro une fois ; il reçoit ici les dix chiffres à
     peindre, dans un ordre tiré au sort pour CETTE saisie et pour elle seule.
     Aucun accès à la base : la réponse est identique, en contenu comme en durée,
     pour un numéro qui correspond à un titulaire et pour un numéro inventé.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/auth/client/login/keypad", async (request, reply) => {
    const parsed = clavierSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const numero = normalizeCustomerNumber(parsed.data.customerNumber);
    // Numéro mal formé : 400, et le plugin de limitation le REMBOURSE (règle
    // « tout »). Une faute de frappe ne coûte donc aucun quota.
    if (!numero) {
      return reply.code(400).send({
        error: "Votre numéro client comporte 10 chiffres et ne commence pas par 0.",
      });
    }

    const { id, chiffres } = tirerDisposition(numero);
    // Jamais en cache : une disposition mise en cache par un proxy serait
    // réaffichée à la connexion suivante, et cesserait d'être à usage unique.
    reply.header("Cache-Control", "no-store");
    return reply.send({
      layoutId: id,
      /** Les dix chiffres à peindre, dans l'ordre d'affichage. */
      touches: chiffres,
      /** Disposition imposée : trois colonnes (variante retenue par le client). */
      colonnes: 3,
      expireDansSecondes: Math.floor(DUREE_DISPOSITION_MS / 1000),
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     CONNEXION PAR CODE À SIX CHIFFRES

     Route SŒUR de /api/auth/client/login : elle en refait exactement les étapes,
     en remplaçant la seule comparaison du mot de passe par celle du code. Tout
     ce qui suit — statut du compte, twoFactorRequired, enrollmentRequired — est
     identique, et c'est ce qui honore l'exigence (c) : le second facteur n'est
     ni affaibli ni rendu facultatif, il est simplement précédé d'un premier
     facteur différent.

     Une route sœur, et non un champ `code` ajouté au schéma de /login : le corps
     serait devenu ambigu, et la règle « connexion-client » du plugin compte les
     ÉCHECS — un 200 « twoFactorRequired » y remettrait le seau à zéro. La règle
     « code-connexion » compte TOUT, pour cette raison exacte.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/auth/client/login/code", async (request, reply) => {
    const parsed = codeLoginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const customerNumber = normalizeCustomerNumber(parsed.data.customerNumber);

    /**
     * Numéro mal formé : EXACTEMENT le refus d'un numéro inconnu, au même coût.
     *
     * Le bcrypt est payé pour rien, sciemment : c'est ce qui aligne la durée sur
     * celle des autres refus. Répondre plus vite ici — ou répondre autre chose —
     * ferait de la forme du numéro un premier tri gratuit.
     */
    if (!customerNumber) {
      await verifyPassword("000000", HACHE_LEURRE);
      return reply.code(401).send({ error: REFUS_CODE });
    }

    /**
     * PLAFOND PAR NUMÉRO, avant tout le reste, et sur le MÊME seau que le mot de
     * passe. Un seau propre au code aurait offert 10 essais mot de passe PLUS 10
     * essais code par quart d'heure : un doublement silencieux du plafond.
     */
    if (customerNumber) {
      const attente = attenteMotDePasse(customerNumber);
      if (attente > 0) {
        const secondes = Math.max(1, Math.ceil(attente / 1000));
        return reply
          .code(429)
          .header("Retry-After", String(secondes))
          .send({
            error:
              "Trop de tentatives de connexion sur ce numéro client. Par sécurité, la connexion " +
              "est suspendue pendant quinze minutes.",
            retryAfter: secondes,
          });
      }
    }

    /**
     * La disposition est BRÛLÉE ici, avant toute lecture en base : approuvée ou
     * refusée, elle ne resservira pas. Un code faux impose donc un clavier neuf,
     * et une capture des positions est inexploitable.
     */
    const codes = customerNumber
      ? consommerDisposition(parsed.data.layoutId, customerNumber, [parsed.data.positions])
      : null;
    const code = codes?.[0];

    if (!code) {
      /**
       * Clavier inconnu, expiré, déjà servi, ou tiré pour un autre numéro. Ce
       * n'est pas un essai de code : on ne consomme donc PAS le seau du
       * titulaire — sinon laisser la page ouverte deux minutes coûterait une
       * tentative. Le 409 est distinct du 401 pour que la page sache qu'il faut
       * redemander un clavier, et non que le code est faux ; il ne dit rien du
       * compte visé, et sort avant toute lecture en base.
       */
      return reply.code(409).send({ clavierPerime: true, error: CLAVIER_PERIME });
    }

    const trouve = customerNumber
      ? await prisma.user.findUnique({ where: { customerNumber } })
      : null;
    /* Client d'une autre banque : même refus, au même coût, qu'un numéro inconnu. */
    const banque = await banqueDeLHote(request.headers.host);
    const user = trouve && !clientHorsBanque(banque, trouve) ? trouve : null;

    /**
     * Le bcrypt est TOUJOURS payé, y compris quand le dossier n'existe pas OU
     * qu'il n'a pas encore de code : le `??` fait comparer contre HACHE_LEURRE,
     * au même coût 12 que passwordHash. Sans cela, la durée de réponse
     * distinguerait « ce numéro a un code » de « ce numéro n'en a pas », et le
     * parcours en deux écrans deviendrait l'oracle d'existence que tout le reste
     * de ce fichier s'emploie à fermer.
     */
    const codeValide = await verifyPassword(code, user?.loginCodeHash ?? HACHE_LEURRE);

    if (!user || !user.loginCodeHash || !codeValide) {
      if (customerNumber) {
        const plafondAtteint = compterEchecMotDePasse(customerNumber);
        // Notifié une seule fois par fenêtre, et seulement si le dossier existe :
        // canal latéral, invisible dans la réponse.
        if (plafondAtteint && user) {
          await journaliser(app, user.id, "CLIENT_LOGIN_CODE_BLOQUE", { ip: request.ip });
          await notify(
            user.id,
            "SECURITY",
            "Trop de codes de connexion erronés",
            "Plusieurs codes erronés viennent d'être saisis pour se connecter à votre espace. " +
              "La connexion à votre numéro client est suspendue pendant quinze minutes. " +
              "Si vous n'êtes pas à l'origine de ces tentatives, quelqu'un cherche peut-être à " +
              "entrer sur votre compte : prévenez votre conseiller.",
            "/app/notifications.html"
          );
          notifierTelegram("securite", "Connexion suspendue : trop de codes de connexion erronés", [
            { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
            { label: "Adresse IP", valeur: request.ip },
            { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
            "Dix codes de connexion erronés en quinze minutes sur ce numéro client. La connexion est suspendue.",
          ]);
        }
      }
      return reply.code(401).send({ error: REFUS_CODE });
    }

    // Code correct : l'ardoise du numéro repart de zéro.
    if (customerNumber) effacerEchecsMotDePasse(customerNumber);
    if (user.status !== "ACTIVE") {
      // Deuxième porte de connexion, MÊME message que la première : deux textes
      // différents pour le même refus feraient croire à deux causes différentes.
      return reply.code(403).send({ error: messageCompteInactif(user) });
    }

    /**
     * SECOND FACTEUR ACTIF — la session se gagne à l'étape suivante, exactement
     * comme après un mot de passe. Rien n'est allégé ici.
     */
    if (user.totpEnabledAt !== null) {
      return reply.send({
        twoFactorRequired: true,
        challenge: signerDefi(user.id, user.tokenVersion),
        message: "Saisissez le code à 6 chiffres de votre application d'authentification.",
      });
    }

    /* Dispensé par la banque → session immédiate. MÊME position que sur la porte
       du mot de passe, et pour la même raison : après le test du second facteur
       actif, à la place exacte de l'enrôlement forcé. Les deux portes doivent
       lire la dispense au même endroit de leur parcours, sinon l'une des deux
       enfermerait le titulaire dans une boucle d'enrôlement que l'autre lui
       épargne — et il ne saurait jamais laquelle utiliser. */
    if (user.totpExemptedAt !== null) {
      return reply.send(
        await sessionDeTitulaireDispense(user, request, "code à 6 chiffres", reply)
      );
    }

    // Second facteur absent → enrôlement forcé, pas de session. Même contrat que
    // /login : c'est /api/client/security/enroll/confirm qui délivrera la session.
    await journaliser(app, user.id, "CLIENT_2FA_ENROLLMENT_REQUIRED", { ip: request.ip });
    return reply.send({
      enrollmentRequired: true,
      enrollToken: signerJetonEnrolement(user.id, user.tokenVersion),
      prenom: user.firstName,
      message:
        "Votre espace exige désormais une double authentification. Activez-la maintenant : " +
        "c'est l'affaire d'une minute, et elle vous sera demandée à chaque connexion.",
    });
  });

  /* ═════════════════════════════════════════════════════════════════════════
     DÉFINIR SON CODE — CE QUI GARANTIT QUE PERSONNE NE RESTE DEHORS

     ⚠️ CE BLOC A ÉTÉ RÉÉCRIT : la coexistence qu'il décrivait N'EXISTE PLUS.

     ─────────────────────────────────────────────────────────────────────────
     CE QUI ÉTAIT ÉCRIT ICI, ET POURQUOI CE N'EST PLUS VRAI

     Le code à six chiffres avait été introduit en COEXISTENCE BORNÉE : tant que
     `loginCodeHash` était null, le titulaire se connectait par mot de passe,
     sans date butoir ; il posait son code après une connexion aboutie, à
     l'écran #definir-panel de login.html ; et le filet de secours consistait à
     REMETTRE `loginCodeHash` à null pour rouvrir la porte du mot de passe.

     Les trois phrases sont devenues fausses le même jour, celui où l'écran de
     connexion a cessé d'offrir le mot de passe :
       · un titulaire sans code n'a plus de porte du tout. La route POST
         /api/auth/client/login existe encore et l'accepterait, mais aucun écran
         ne l'appelle — et l'on ne demande pas à quelqu'un de forger une requête
         HTTP pour rentrer chez lui ;
       · #definir-panel n'est atteignable qu'après une connexion par mot de
         passe : il n'est donc plus atteint. Ce PUT reste le seul chemin vers un
         code, mais il exige déjà une SESSION — il ne sert plus qu'à CHANGER un
         code, jamais à en poser un premier ;
       · effacer le code n'ouvre plus rien : POST .../security/login-code/reset
         refuse désormais, par 409, pour cette raison exacte.

     ─────────────────────────────────────────────────────────────────────────
     CE QUI GARANTIT AUJOURD'HUI QUE PERSONNE NE RESTE DEHORS

     UNE SEULE colonne décide : la présence d'un code. Deux routes, et deux
     seulement, en écrivent un — et AUCUNE ne l'efface :
       1. POST /api/auth/client/register, à l'ouverture du compte : `loginCode`
          y est OBLIGATOIRE. Tout dossier ouvert depuis est donc en règle dès sa
          création, sans aucune étape ultérieure ;
       2. POST /api/admin/users/:id/security/login-code/set (adminSecurity.ts),
          le filet du back-office : un conseiller engendre un code provisoire,
          le dicte au titulaire, et l'écriture lève au passage l'ardoise de
          tentatives du numéro. C'est ce qui a fait rentrer la clientèle
          antérieure — 88 dossiers sur 91 n'avaient aucun code au moment du
          basculement — et c'est ce qui dépanne un code oublié.

     Le tableau des états qui l'établit, ligne par ligne, vit au-dessus de cette
     route-là : routes/adminSecurity.ts. Ne pas en tenir une seconde copie ici.

     CE PUT, LUI, RESTE CE QU'IL A TOUJOURS ÉTÉ : le geste par lequel un
     titulaire choisit SON code, session en main et mot de passe à l'appui. Un
     échec ici n'enferme personne — il n'écrit rien, et le code en place
     continue d'ouvrir la connexion. C'est aussi le seul moyen d'éteindre
     `loginCodeSetByAdminAt`, c'est-à-dire de reprendre à son conseiller le
     secret qu'il a dicté.
     ═════════════════════════════════════════════════════════════════════════ */

  /** Le titulaire a-t-il déjà un code ? Aucun secret, un booléen et une date. */
  app.get(
    "/api/auth/client/code-connexion",
    { preHandler: requireClient },
    async (request, reply) => {
      const user = await prisma.user.findUnique({
        where: { id: request.auth!.sub },
        select: {
          loginCodeHash: true,
          loginCodeUpdatedAt: true,
          loginCodeSetByAdminAt: true,
          customerNumber: true,
        },
      });
      if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });
      reply.header("Cache-Control", "no-store");
      return reply.send({
        defini: user.loginCodeHash !== null,
        misAJourLe: user.loginCodeUpdatedAt,
        /**
         * CE CODE A-T-IL ÉTÉ DICTÉ PAR UN CONSEILLER ?
         *
         * Un booléen, jamais la date : la page n'en fait qu'un aiguillage, et
         * une date de plus dans une réponse est une donnée de plus à protéger.
         *
         * C'est le SERVEUR qui décide s'il faut proposer au titulaire de
         * choisir son propre code, et c'est la seule information qui le
         * permette : depuis que l'écran de connexion ne propose plus que le
         * code, la page ne peut plus déduire de son propre parcours qu'un
         * secret connu d'un tiers ouvre ce compte. Elle ne le devine donc pas
         * — elle le demande ici, derrière `requireClient`, à quelqu'un qui est
         * déjà entré. Rendu à un anonyme, ce booléen dirait « ce dossier a été
         * dépanné récemment », ce qui n'a rien à faire hors d'une session.
         */
        poseParConseiller: user.loginCodeSetByAdminAt !== null,
        // Son propre numéro, qu'il lit déjà sur son profil : la page en a besoin
        // pour demander un clavier, et ne doit pas dépendre de ce qu'elle a
        // gardé en mémoire depuis l'écran précédent.
        customerNumber: user.customerNumber,
      });
    }
  );

  const definitionCodeSchema = z.object({
    password: z.string().min(1, "Mot de passe requis"),
    layoutId: z.string().trim().min(1, "Clavier manquant").max(64, "Clavier invalide"),
    positions: positionsSchema,
    positionsConfirmation: positionsSchema,
  });

  app.put(
    "/api/auth/client/code-connexion",
    { preHandler: requireClient },
    async (request, reply) => {
      const parsed = definitionCodeSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

      const user = await prisma.user.findUnique({ where: { id: request.auth!.sub } });
      if (!user) return reply.code(401).send({ error: "Session expirée ou compte inactif" });
      if (!user.customerNumber) {
        // Sans numéro client, il n'y a pas de connexion par code possible : la
        // migration 20260807090000 en a attribué un à chaque ligne, ce cas ne
        // devrait pas exister — on le dit plutôt que d'écrire un code inutilisable.
        return reply.code(409).send({
          error:
            "Votre dossier n'a pas encore de numéro client : votre conseiller doit vous en " +
            "attribuer un avant que vous puissiez définir un code.",
        });
      }

      if (!consommerEssaiDefinition(user.id)) {
        return reply.code(429).send({ error: "Trop de tentatives. Réessayez dans 15 minutes." });
      }

      /**
       * MOT DE PASSE EXIGÉ, y compris pour la toute première définition.
       *
       * Une session seule ne suffit pas : un poste resté ouvert permettrait
       * sinon à un tiers de POSER un code — ce qui refermerait du même geste la
       * porte du mot de passe pour le titulaire légitime, qui devrait appeler sa
       * banque pour rentrer chez lui. Exactement la logique de security.ts, qui
       * exige déjà le mot de passe pour poser le PIN ou enrôler une application.
       */
      if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
        await journaliser(app, user.id, "CLIENT_LOGIN_CODE_SET_FAILED", { motif: "mot de passe" });
        return reply.code(400).send({ error: "Mot de passe incorrect." });
      }
      /**
       * Ardoise effacée DÈS que le mot de passe est prouvé — le patron du code
       * PIN (security.ts). Ce compteur protège le MOT DE PASSE, pas la patience
       * du client : sans cette ligne, deux codes refusés pour trivialité et une
       * faute de recopie suffisaient à fermer l'écran pour un quart d'heure,
       * alors que rien n'avait été deviné.
       */
      effacerEssaisDefinition(user.id);

      // Saisie ET confirmation lues sur la MÊME disposition, en un seul appel.
      const codes = consommerDisposition(parsed.data.layoutId, user.customerNumber, [
        parsed.data.positions,
        parsed.data.positionsConfirmation,
      ]);
      if (!codes) return reply.code(409).send({ clavierPerime: true, error: CLAVIER_PERIME });
      const [code, confirmation] = codes as [string, string];

      if (code !== confirmation) {
        return reply.code(400).send({
          error: "Les deux saisies ne correspondent pas. Recommencez sur le clavier ci-dessous.",
        });
      }

      /**
       * REFUS DES CODES PRÉVISIBLES — garde-fou (b), et il ne se contente pas
       * des motifs : la date de naissance du titulaire est EN BASE, elle figure
       * sur la pièce d'identité de son dossier, et un conseiller la lit au
       * téléphone. `birthDate` est nullable — la fonction rend false sans
       * broncher pour la clientèle antérieure, qui doit pouvoir choisir un code.
       */
      if (
        codeTropDevinable(code) ||
        codeEstUneDateDeNaissance(code, user.birthDate) ||
        codeEstDansLeNumeroClient(code, user.customerNumber)
      ) {
        return reply.code(400).send({ error: CODE_TROP_FAIBLE });
      }
      if (await verifyPassword(code, user.passwordHash)) {
        return reply
          .code(400)
          .send({ error: "Votre code de connexion doit être différent de votre mot de passe." });
      }
      // Le PIN confirme les connexions par QR code depuis le téléphone : un seul
      // secret pour les deux usages ferait qu'une épaule regardée ouvre tout.
      if (user.pinHash && (await verifyPassword(code, user.pinHash))) {
        return reply
          .code(400)
          .send({ error: "Votre code de connexion doit être différent de votre code PIN." });
      }

      const premierCode = user.loginCodeHash === null;

      /**
       * tokenVersion INCRÉMENTÉ, exactement comme au changement de mot de passe
       * (profile.ts). Sans cela, le geste défensif d'un client qui change son
       * code parce qu'il se croit compromis laisserait jusqu'à 12 h d'accès à
       * l'intrus déjà connecté.
       *
       * Conséquence assumée : la session qui vient de faire cet appel tombe elle
       * aussi. On en émet donc une NEUVE ci-dessous, sur le modèle de
       * /enroll/confirm — le client n'est jamais déconnecté par son propre geste.
       */
      const maj = await prisma.user.update({
        where: { id: user.id },
        data: {
          loginCodeHash: await hashPassword(code),
          loginCodeUpdatedAt: new Date(),
          /**
           * LE DRAPEAU « CODE DICTÉ PAR UN CONSEILLER » S'ÉTEINT ICI, et c'est
           * le pendant exact de `passwordResetByAdminAt: null` dans profile.ts.
           *
           * Le titulaire vient de choisir un code que personne d'autre ne
           * connaît : la fiche du back-office ne doit plus avertir qu'un
           * conseiller sait par cœur le secret qui ouvre ce compte. Sans cette
           * ligne, l'avertissement resterait affiché à vie et finirait par ne
           * plus rien vouloir dire — donc par ne plus être lu le jour où il est
           * vrai. Écrit dans la MÊME mise à jour que la nouvelle empreinte : les
           * deux ne peuvent pas diverger.
           */
          loginCodeSetByAdminAt: null,
          tokenVersion: { increment: 1 },
        },
        select: { tokenVersion: true },
      });

      await notify(
        user.id,
        "SECURITY",
        premierCode ? "Code de connexion défini" : "Code de connexion modifié",
        (premierCode
          ? "Votre code de connexion à 6 chiffres vient d'être défini. C'est désormais lui, et " +
            "non votre mot de passe, qui vous connecte à votre espace — votre mot de passe reste " +
            "demandé pour modifier votre email ou vos réglages de sécurité."
          : "Votre code de connexion à 6 chiffres vient d'être modifié.") +
          " Toutes vos sessions ouvertes ont été fermées. Si vous n'êtes pas à l'origine de ce " +
          "changement, contactez immédiatement votre conseiller.",
        "/app/profile.html"
      );
      await journaliser(
        app,
        user.id,
        premierCode ? "CLIENT_LOGIN_CODE_SET" : "CLIENT_LOGIN_CODE_CHANGED",
        { ip: request.ip }
      );

      // La session neuve, porteuse du tokenVersion à jour.
      const token = signToken({ sub: user.id, role: "CLIENT", tv: maj.tokenVersion });
      setAuthCookies(reply, token);
      return reply.send({
        ok: true,
        token,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          customerNumber: user.customerNumber,
        },
        message: premierCode
          ? "Code de connexion défini. À votre prochaine visite, vous entrerez avec votre numéro " +
            "client et ce code — puis votre application d'authentification, comme aujourd'hui."
          : "Code de connexion modifié.",
      });
    }
  );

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
    const banque = await banqueDeLHote(request.headers.host);
    const motDePasseBon = !!admin && (await verifyPassword(password, admin.passwordHash));
    /* L'administrateur d'une autre banque n'entre pas par cette adresse (le SUPERADMIN, si). */
    if (!admin || !motDePasseBon || adminHorsBanque(banque, admin)) {
      /**
       * Compté sur l'email SAISI, existant ou non : le comptage lui-même ne dit
       * donc rien de l'existence du compte. La trace et l'alerte, elles, ne
       * partent que si le compte existe — sinon un inconnu qui tape n'importe
       * quelle adresse remplirait le journal d'audit et le canal Telegram.
       */
      const plafondAtteint = compterEchecAdmin(email);
      if (plafondAtteint && admin) {
        await journaliser(app, admin.id, "ADMIN_LOGIN_BLOQUE", { ip: request.ip }, "AdminUser");
        notifierTelegram("securite", "Forçage de la connexion au back-office", [
          { label: "Compte visé", valeur: admin.email },
          { label: "Adresse IP", valeur: request.ip },
          { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
          `${MAX_ECHECS_ADMIN} mots de passe erronés en quinze minutes sur ce compte d'administration, ` +
            "toutes adresses confondues. La connexion est suspendue le temps de la fenêtre. " +
            "Si vous n'êtes pas à l'origine de ces essais, changez ce mot de passe.",
        ]);
      }
      return reply.code(401).send({ error: "Email ou mot de passe incorrect" });
    }

    // Mot de passe correct : l'ardoise de cet email repart de zéro.
    effacerEchecsAdmin(email);

    /* Admin suspendu par un SUPERADMIN : on NE LIVRE PAS de session. On
       compte le passage pour qu'une suspension ne devienne pas un moyen
       commode de brute-forcer un mot de passe (le SUPERADMIN peut relire
       les AuditLog pour voir si quelqu'un essaie). On rend 403 et un
       libellé explicite : « suspendu », pas « incorrect ». */
    if (admin.suspendedAt) {
      await journaliser(
        app,
        admin.id,
        "ADMIN_LOGIN_REFUSE_SUSPENDU",
        { ip: request.ip },
        "AdminUser"
      );
      return reply.code(403).send({
        error: "Ce compte est suspendu. Contactez un SUPERADMIN pour le réactiver.",
      });
    }

    /* Étape 1 → 2 quand la 2FA est activée sur ce compte. On NE POSE PAS
       encore les cookies : tant que le second facteur n'est pas validé,
       il n'y a pas de session. Le challenge est un JWT court (5 min) qui
       indique à /login/totp de quel admin il s'agit. */
    if (admin.totpEnabledAt) {
      const challenge = signAdminChallenge(admin.id);
      return reply.send({ step: "totp", challenge });
    }

    const token = signToken({
      sub: admin.id,
      role: "ADMIN",
      adminRole: admin.role,
      // Sans ce numéro, un mot de passe réinitialisé verrouillait le compte pour toujours.
      tv: admin.tokenVersion,
    });
    setAuthCookies(reply, token);
    notifierTelegram("connexion_admin", "Connexion au back-office", [
      { label: "Administrateur", valeur: admin.name || admin.email },
      { label: "Rôle", valeur: admin.role },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
    ]);
    return reply.send({
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        role: admin.role,
        bankId: admin.bankId,
      },
    });
  });

  /* Étape 2 du login admin lorsque la 2FA est activée. Le challenge sort
     de l'étape 1 ; `code` est soit un TOTP soit un code de secours.
     Rate-limit : voir lib/authRateLimit.ts, règle « admin-totp ». */
  app.post("/api/auth/admin/login/totp", async (request, reply) => {
    const parsed = z
      .object({
        challenge: z.string().min(1),
        code: z.string().trim().min(1).max(32),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const adminId = verifyAdminChallenge(parsed.data.challenge);
    if (!adminId) {
      return reply
        .code(401)
        .send({ error: "Session de connexion expirée. Reprenez au mot de passe." });
    }

    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        bankId: true,
        tokenVersion: true,
        totpEnabledAt: true,
        totpSecretEncrypted: true,
        totpBackupCodesHashed: true,
      },
    });
    if (!admin || !admin.totpEnabledAt) {
      return reply.code(401).send({ error: "Compte invalide pour la revérification 2FA." });
    }

    /* On réutilise la vérification TOTP + bascule sur backup code déjà
       éprouvée côté client. decryptSecret peut rendre null si le secret
       est corrompu — on refuse plutôt que d'ignorer. */
    let okTotp = false;
    const secret = decryptSecret(admin.totpSecretEncrypted);
    if (secret) okTotp = await verifierCodeTotp(secret, parsed.data.code);

    let nouveauxBackupsJson: string | null = null;
    if (!okTotp) {
      nouveauxBackupsJson = consommerCodeSecours(admin.totpBackupCodesHashed, parsed.data.code);
    }
    if (!okTotp && !nouveauxBackupsJson) {
      return reply.code(401).send({ error: "Code invalide." });
    }

    if (nouveauxBackupsJson) {
      await prisma.adminUser.update({
        where: { id: admin.id },
        data: { totpBackupCodesHashed: nouveauxBackupsJson },
      });
    }

    const token = signToken({
      sub: admin.id,
      role: "ADMIN",
      adminRole: admin.role,
      // Sans ce numéro, un mot de passe réinitialisé verrouillait le compte pour toujours.
      tv: admin.tokenVersion,
    });
    setAuthCookies(reply, token);
    notifierTelegram("connexion_admin", "Connexion au back-office (2FA validée)", [
      { label: "Administrateur", valeur: admin.name || admin.email },
      { label: "Rôle", valeur: admin.role },
      { label: "Adresse IP", valeur: request.ip },
      { label: "Heure", valeur: new Date().toLocaleString("fr-FR") },
      { label: "Code", valeur: okTotp ? "TOTP" : "Code de secours" },
    ]);
    return reply.send({
      token,
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        role: admin.role,
        bankId: admin.bankId,
      },
    });
  });

  /* Audit sécurité : route de déconnexion EXPLICITE côté serveur.
     Jusqu'ici le front se contentait de vider son localStorage, mais avec
     la session en cookie HttpOnly le navigateur ne peut PAS l'effacer
     tout seul — il faut que le serveur le fasse via Set-Cookie
     (Max-Age=0). On n'exige pas d'auth réelle : un POST sur cette route
     doit toujours réussir à nettoyer, même si le cookie est périmé ou
     absent. Pas de vérif CSRF non plus — demander un token CSRF pour se
     déconnecter n'apporte rien et empêcherait un logout de secours. */
  app.post("/api/auth/logout", async (_request, reply) => {
    clearAuthCookies(reply);
    return reply.send({ ok: true });
  });
}
