import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import {
  getSiteSetting,
  SINGLETON_ID,
  LOGO_HAUTEUR_MIN,
  LOGO_HAUTEUR_MAX,
  POLICES_AUTORISEES,
  LOGIN_MODES_FOND,
  THEME_PRESETS_AUTORISES,
  THEME_PRESET_DEFAUT,
  LOGIN_LAYOUTS_AUTORISES,
} from "../lib/siteConfig.js";
import { storeUpload, deleteUploadFile, UploadError, MAX_UPLOAD_BYTES } from "../lib/uploads.js";
import { SUPPORTED_IBAN_COUNTRIES } from "../lib/iban.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import { TELEGRAM_EVENEMENTS, estEvenementConnu, testerTelegram } from "../lib/telegram.js";
import { situerMedia, mediaExiste } from "../lib/logoFichier.js";
import { diagnosticLogoEmail } from "../lib/mailer.js";
import { diagnosticLogoPdf } from "../lib/pdf.js";

/**
 * Ligne de configuration débarrassée de ses SECRETS.
 *
 * GET /settings renvoie la ligne SiteSetting ENTIÈRE au panneau d'administration :
 * sans ce filtre, le jeton chiffré du bot Telegram et le mot de passe SMTP chiffré
 * partiraient sur le réseau et finiraient dans le cache du navigateur à chaque
 * ouverture de l'écran « Site web ». Ni l'un ni l'autre ne sort d'ici par AUCUNE
 * route : l'état du branchement Telegram se lit sur /telegram (quatre derniers
 * caractères du jeton), celui du SMTP sur /api/admin/config/smtp (un simple
 * booléen « mot de passe enregistré »).
 *
 * ⚠️ Toute colonne secrète ajoutée à SiteSetting doit être retirée ICI.
 */
function sansSecrets<
  T extends { telegramBotTokenEncrypted?: string | null; smtpPasswordEncrypted?: string | null },
>(setting: T) {
  const { telegramBotTokenEncrypted: _jeton, smtpPasswordEncrypted: _mdp, ...reste } = setting;
  return reste;
}

/**
 * Devises proposées à l'admin. Ce sont des ÉTIQUETTES : OpenBanking ne convertit
 * jamais un montant d'une devise à l'autre, ni à la création ni au changement.
 */
export const SUPPORTED_CURRENCIES = [
  { code: "XOF", libelle: "Franc CFA (UEMOA)", symbole: "F CFA" },
  { code: "XAF", libelle: "Franc CFA (CEMAC)", symbole: "FCFA" },
  { code: "EUR", libelle: "Euro", symbole: "€" },
  { code: "USD", libelle: "Dollar américain", symbole: "$" },
  { code: "MAD", libelle: "Dirham marocain", symbole: "DH" },
  { code: "GBP", libelle: "Livre sterling", symbole: "£" },
  { code: "CHF", libelle: "Franc suisse", symbole: "CHF" },
  { code: "CAD", libelle: "Dollar canadien", symbole: "$ CA" },
  { code: "NGN", libelle: "Naira nigérian", symbole: "₦" },
  { code: "GHS", libelle: "Cedi ghanéen", symbole: "₵" },
  { code: "TND", libelle: "Dinar tunisien", symbole: "DT" },
  { code: "DZD", libelle: "Dinar algérien", symbole: "DA" },
] as const;

export const CURRENCY_CODES: string[] = SUPPORTED_CURRENCIES.map((c) => c.code);

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim())
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

const settingsSchema = z.object({
  brandPrefix: z.string().min(1).max(20).optional(),
  brandSuffix: z.string().max(20).optional(),
  tagline: z.string().min(1).max(160).optional(),
  logoUrl: nullableText(300),
  cardLogoUrl: nullableText(300),
  faviconUrl: nullableText(300),
  heroTitle: z.string().min(1).max(220).optional(),
  heroSubtitle: z.string().min(1).max(400).optional(),
  footerText: z.string().min(1).max(400).optional(),
  legalNotice: z.string().min(1).max(1200).optional(),
  contactEmail: nullableText(160),
  contactPhone: nullableText(60),
  contactAddress: nullableText(240),
  /// Devise des comptes créés ENSUITE. N'affecte aucun compte existant.
  defaultCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => CURRENCY_CODES.includes(c), "Devise non prise en charge")
    .optional(),
  /// Pays utilisé pour fabriquer les IBAN (clé mod-97 valide).
  ibanCountry: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => SUPPORTED_IBAN_COUNTRIES.includes(c), "Pays IBAN non pris en charge")
    .optional(),
  /// Préfixe des numéros de compte (« EK » → EK1234567890). Appliqué aux comptes
  /// créés ENSUITE : renuméroter l'existant casserait les bénéficiaires enregistrés
  /// et les notes du registre qui citent ces numéros.
  accountPrefix: z
    .string()
    .trim()
    .toUpperCase()
    .refine(
      (v) => /^[A-Z]{2,6}$/.test(v),
      "Le préfixe doit contenir 2 à 6 lettres (A-Z), sans chiffre ni espace"
    )
    .optional(),

  /**
   * BIC / SWIFT imprimé sur l'attestation d'IBAN.
   *
   * Format ISO 9362 : 4 lettres (banque) + 2 lettres (pays) + 2 alphanumériques
   * (place) + 3 alphanumériques facultatifs (agence) — soit 8 ou 11 caractères.
   * Le champ vide REMET LA VALEUR À NULL : l'attestation ressort alors sans
   * ligne BIC, ce qui est le comportement voulu. Un BIC approximatif ferait
   * rejeter le virement par la banque du donneur d'ordre : on préfère l'absence.
   */
  bic: z
    .string()
    .max(20)
    .transform((v) => v.trim().toUpperCase())
    .transform((v) => (v === "" ? null : v))
    .refine(
      (v) => v === null || /^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(v),
      "BIC invalide : 8 ou 11 caractères (ex. EKBAFRPPXXX)"
    )
    .nullable()
    .optional(),

  /// Interrupteur du logo sur les documents PDF. À false, le rendu retombe sur
  /// le repli TEXTE déjà codé dans lib/pdf.ts — jamais sur un document nu.
  pdfLogoEnabled: z.boolean().optional(),

  /// « logo_seul » ou « logo_et_nom ». En « logo_seul », le nom de la banque
  /// reste dans l'arbre d'accessibilité (aria-label / .visually-hidden).
  logoDisplayMode: z.enum(["logo_seul", "logo_et_nom"]).optional(),

  /**
   * Hauteur d'affichage du logo À L'ÉCRAN, en pixels.
   *
   * REFUSÉ hors bornes plutôt que rogné en silence : un administrateur qui
   * demande 200 px doit lire pourquoi il ne les aura pas, sinon il enregistrera
   * trois fois de suite en croyant à une panne. Les bornes viennent de
   * lib/siteConfig.ts — elles sont aussi appliquées à la LECTURE, pour le cas
   * d'une ligne modifiée hors de cette route.
   *
   * Ce réglage ne concerne que l'écran : ni lib/mailer.ts (plafond 44 × 200 px,
   * qui n'agrandit jamais un logo) ni lib/pdf.ts (cadre 120 × 40 pt) ne le
   * lisent. Voir la note du schéma Prisma pour le détail de ce choix.
   */
  logoHeightPx: z
    .number()
    .int("La hauteur du logo doit être un nombre entier de pixels.")
    .min(LOGO_HAUTEUR_MIN, `La hauteur du logo ne peut pas descendre sous ${LOGO_HAUTEUR_MIN} px.`)
    .max(
      LOGO_HAUTEUR_MAX,
      `La hauteur du logo ne peut pas dépasser ${LOGO_HAUTEUR_MAX} px : au-delà, ` +
        `la barre de tête déborde sur téléphone et la marque quitte la ligne du bouton de menu.`
    )
    .optional(),

  /**
   * Preset de thème (feuille de style complète). Choix fermé : une valeur hors
   * liste retombe sur 'defaut' côté lecture. Quand ce n'est pas 'defaut',
   * shared/site-config.js charge /shared/themes/<preset>.css et ignore les
   * quatre champs couleur/police ci-dessous.
   */
  themePreset: z
    .enum(THEME_PRESETS_AUTORISES, {
      errorMap: () => ({
        message: `Preset de thème inconnu. Choix admis : ${THEME_PRESETS_AUTORISES.join(", ")}.`,
      }),
    })
    .optional(),

  /**
   * Modèle de page de connexion. Choix fermé, indépendant du thème : un
   * admin peut combiner un preset « pro-banque » avec un layout
   * « biometric-first », ou un preset « neo-sombre » avec un layout
   * « fullscreen-steps ». Une valeur hors liste retombe sur 'defaut' côté
   * lecture (bornerLoginLayout).
   */
  loginLayout: z
    .enum(LOGIN_LAYOUTS_AUTORISES, {
      errorMap: () => ({
        message: `Modèle de page de connexion inconnu. Choix admis : ${LOGIN_LAYOUTS_AUTORISES.join(", ")}.`,
      }),
    })
    .optional(),

  /* ─── THÈME VISUEL ─────────────────────────────────────────────────────
     Trois couleurs hexadécimales et une police choisie dans une liste
     fermée. La validation s'applique À LA SAISIE (ici) ET À LA LECTURE
     (siteConfig.ts) : une base restaurée depuis une autre version, ou
     écrite à la main, ne peut pas renvoyer un token invalide aux trois
     frontends. Les variantes (hover, press, soft) sont dérivées par le
     frontend — ne pas les ajouter ici.
     ────────────────────────────────────────────────────────────────── */
  themePrimary: z
    .string()
    .regex(
      /^#[0-9a-fA-F]{6}$/,
      "Couleur primaire invalide : écrire au format #RRGGBB (ex. #213A38)."
    )
    .transform((v) => v.toUpperCase())
    .optional(),
  themeAccent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Couleur d'accent invalide : écrire au format #RRGGBB.")
    .transform((v) => v.toUpperCase())
    .optional(),
  themeSurface: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Couleur de fond invalide : écrire au format #RRGGBB.")
    .transform((v) => v.toUpperCase())
    .optional(),
  themeFontFamily: z
    .enum(POLICES_AUTORISEES, {
      errorMap: () => ({
        message:
          `Police non prise en charge. Choisir dans : ${POLICES_AUTORISEES.join(", ")}. ` +
          `Une famille absente de cette liste ferait retomber les trois frontends sur ` +
          `la police système.`,
      }),
    })
    .optional(),

  /* ─── ÉCRAN DE CONNEXION ───────────────────────────────────────────────
     Les deux textes sont OPTIONNELS et nullable : vides, siteConfig.ts
     retombe sur heroTitle et tagline. Le mode « image » sans URL de fond
     est ACCEPTÉ ici (l'admin peut enregistrer le mode et téléverser
     ensuite) ; le repli vers « degrade » est décidé à la lecture.
     ────────────────────────────────────────────────────────────────── */
  loginBackgroundMode: z.enum(LOGIN_MODES_FOND).optional(),
  loginBackgroundUrl: nullableText(300),
  loginTitle: nullableText(120),
  loginSubtitle: nullableText(300),
});

/* ═══════════════════════════════════════════════════════════════════════════
   DIAGNOSTIC DES VISUELS — DIRE QUE LE REPLI EST EN TRAIN DE JOUER

   Un logo se configure en écrivant une URL dans une colonne de texte. Rien, ni
   à l'enregistrement ni à l'usage, ne vérifiait que le fichier existe. Quand il
   manque, les e-mails et les documents PDF retombent — correctement — sur leur
   repli TEXTE : le courrier part, le relevé s'imprime, le nom de la banque est
   écrit à la place de l'image. Personne ne le dit à l'administrateur, qui voit
   une URL renseignée, un interrupteur « logo sur les PDF » allumé, et en conclut
   que ses documents portent un logo.

   Ce diagnostic répond à cette question-là, et à elle seule. Il ne change AUCUN
   repli — ils sont bons et restent intacts — il les rend visibles.

   Précédent de rédaction déjà dans ce fichier : `jetonIllisible`, plus bas,
   écrit exactement pour ce motif — « sinon l'admin croit la fonction branchée
   alors que rien ne partira jamais ».

   Calculé à la lecture, jamais stocké : aucune colonne, aucune migration. Le
   coût est de trois `fs.access` par ouverture de l'écran.
   ═══════════════════════════════════════════════════════════════════════════ */

type EtatVisuel = "AUCUN" | "OK" | "FICHIER_ABSENT" | "HORS_MEDIATHEQUE";

interface VisuelDiagnostique {
  champ: "logoUrl" | "cardLogoUrl" | "faviconUrl";
  libelle: string;
  url: string | null;
  etat: EtatVisuel;
  /** Phrase prête à afficher, ou null quand tout va bien. */
  message: string | null;
}

const VISUELS: ReadonlyArray<{
  champ: VisuelDiagnostique["champ"];
  libelle: string;
  /** Où ce visuel apparaît — cité tel quel dans le message. */
  emplois: string;
}> = [
  {
    champ: "logoUrl",
    libelle: "Logo du site",
    emplois: "l'en-tête des pages, le bandeau des e-mails et les documents PDF",
  },
  {
    champ: "cardLogoUrl",
    libelle: "Logo imprimé sur les cartes bancaires",
    emplois: "le visuel des cartes dans l'espace client",
  },
  { champ: "faviconUrl", libelle: "Favicon", emplois: "l'onglet du navigateur" },
];

async function diagnostiquerVisuel(
  definition: (typeof VISUELS)[number],
  url: string | null
): Promise<VisuelDiagnostique> {
  const brut = (url ?? "").trim();
  const socle = { champ: definition.champ, libelle: definition.libelle, url: brut || null };
  if (!brut) return { ...socle, etat: "AUCUN", message: null };

  const place = situerMedia(brut);
  if (!place) {
    /* URL externe ou chemin inattendu : ce n'est pas « manquant », c'est
       « hors de portée ». Le site peut l'afficher ; les e-mails et les PDF, non,
       et c'est délibéré (une image hébergée ailleurs révélerait à ce tiers
       l'adresse IP et l'heure d'ouverture de chaque client de la banque). */
    return {
      ...socle,
      etat: "HORS_MEDIATHEQUE",
      message:
        `${definition.libelle} : l'adresse « ${brut} » ne désigne pas un fichier de la médiathèque. ` +
        `Les e-mails et les documents PDF ne l'utiliseront pas — ils écriront le nom de la banque à la place.`,
    };
  }
  if (!(await mediaExiste(place.fichier))) {
    return {
      ...socle,
      etat: "FICHIER_ABSENT",
      message:
        `${definition.libelle} : le fichier « ${brut} » est enregistré, mais il est ABSENT du serveur. ` +
        `Aucune image n'apparaît donc dans ${definition.emplois}. ` +
        `Choisissez une image de la médiathèque ci-dessous, ou téléversez-en une.`,
    };
  }
  return { ...socle, etat: "OK", message: null };
}

/**
 * État réel des trois visuels + ce qui part vraiment dans les courriers et les
 * documents. Les phrases sont composées ICI, au serveur : l'écran les affiche
 * telles quelles, et un exploitant qui lit l'API voit le même diagnostic.
 */
async function diagnosticVisuels(setting: {
  logoUrl: string | null;
  cardLogoUrl: string | null;
  faviconUrl: string | null;
  pdfLogoEnabled: boolean;
}) {
  const visuels = await Promise.all(VISUELS.map((d) => diagnostiquerVisuel(d, setting[d.champ])));
  const enDefaut = visuels.filter(
    (v) => v.etat === "FICHIER_ABSENT" || v.etat === "HORS_MEDIATHEQUE"
  );

  const [email, pdf] = await Promise.all([
    diagnosticLogoEmail(setting.logoUrl),
    diagnosticLogoPdf(setting.logoUrl, setting.pdfLogoEnabled),
  ]);

  /* Le bloc « Affichage du logo » a son propre message : l'interrupteur peut
     être allumé alors qu'aucun logo n'est imprimable, et c'est précisément le
     cas qui trompe. */
  let messageDocuments: string | null = null;
  if (email.configure && !pdf.fichierUtilisable) {
    messageDocuments =
      pdf.motif === "SVG"
        ? "Le logo enregistré est au format SVG : les documents PDF ne savent pas le dessiner et les " +
          "e-mails le suppriment. Les deux retombent sur le rendu TEXTE — le nom de la banque écrit en " +
          "toutes lettres. Rien n'est bloqué, mais l'interrupteur ci-dessous ne changera rien tant que " +
          "le logo n'est pas remplacé par un PNG ou un JPEG."
        : "Le logo enregistré n'est pas utilisable (fichier absent ou hors médiathèque) : les e-mails et " +
          "les documents PDF partent avec le NOM de la banque écrit en toutes lettres, sans image. Ce " +
          "repli est voulu et rien n'est bloqué — mais l'interrupteur ci-dessous ne changera rien tant " +
          "que le fichier manquera.";
  }

  /* Précision SECONDAIRE, pas une alerte : le fichier est bon, c'est l'adresse
     publique qui manque. C'est le cas NORMAL en développement, et c'est
     exactement ce qui faisait croire à un administrateur ayant corrigé
     PUBLIC_BASE_URL qu'il avait réglé un logo manquant. */
  const detailDocuments =
    email.configure && email.fichierUtilisable && !email.racinePublique
      ? "Les documents PDF impriment bien ce logo. Les e-mails, eux, partent sans image tant que " +
        "PUBLIC_BASE_URL n'est pas une adresse https publique : une adresse locale afficherait une " +
        "image cassée dans les boîtes de réception."
      : null;

  return {
    visuels,
    fichiersManquants: enDefaut.length,
    /** Alerte posée au-dessus des trois champs d'image. */
    message: enDefaut.length ? enDefaut.map((v) => v.message).join(" ") : null,
    documents: {
      pdfLogoEnabled: setting.pdfLogoEnabled,
      logoDansLesPdf: pdf.logoDansLesPdf,
      logoDansLesEmails: email.logoDansLesEmails,
      racinePubliqueEmail: email.racinePublique,
      message: messageDocuments,
      detail: detailDocuments,
    },
  };
}

const slideSchema = z.object({
  imageUrl: nullableText(300),
  eyebrow: nullableText(60),
  title: z.string().min(1).max(180),
  subtitle: nullableText(400),
  ctaLabel: nullableText(60),
  ctaHref: nullableText(300),
  position: z.number().int().min(0).max(999).optional(),
  active: z.boolean().optional(),
});

const imageSchema = z.object({
  section: z.string().min(1).max(40).optional(),
  imageUrl: z.string().min(1).max(300),
  alt: z.string().max(200).optional(),
  caption: nullableText(200),
  position: z.number().int().min(0).max(999).optional(),
  active: z.boolean().optional(),
});

export async function adminSiteRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  // ── Réglages généraux ──────────────────────────────────
  /* Le diagnostic des visuels voyage AVEC les réglages : c'est la réponse déjà
     lue au chargement de l'écran « Site web ». Un appel séparé finirait par ne
     plus être fait, et l'écran retomberait dans le silence d'origine. */
  app.get("/api/admin/site/settings", async () => {
    const setting = await getSiteSetting();
    return { ...sansSecrets(setting), diagnosticVisuels: await diagnosticVisuels(setting) };
  });

  /* ─────────────────── API THÈME — pour orchestrateurs externes ─────────────────
     EKPanel (ou tout autre orchestrateur : Ansible, Terraform, un wizard) peut
     avoir besoin de poser UNIQUEMENT le preset de thème, sans toucher aux 50
     autres réglages de /settings. Cette route dédiée :
       · N'accepte qu'UN seul champ (preset)
       · Est la cible publiée de l'API, stable, versionnable
       · Est auditée comme UPDATE_SITE_THEME, isolable d'un UPDATE_SITE_SETTINGS
     Le preset est validé contre THEME_PRESETS_AUTORISES (bornerPreset filtre
     en lecture mais ici on refuse en écriture : un preset inconnu est un bug
     côté orchestrateur, mieux vaut un 400 qu'un « défaut silencieux »).

     Pas de requireAdminSudo : ce n'est pas une opération sensible (aucune
     fuite, aucun verrouillage), et l'exiger forcerait EKPanel à présenter
     un formulaire TOTP à l'utilisateur rien que pour changer de thème.
     Le SUPERADMIN connecté suffit, comme pour PUT /settings sur themePreset. */
  app.get("/api/admin/site/theme", async () => {
    const setting = await getSiteSetting();
    return {
      preset: setting.themePreset ?? THEME_PRESET_DEFAUT,
      presetsDisponibles: THEME_PRESETS_AUTORISES,
    };
  });

  app.post("/api/admin/site/theme", async (request, reply) => {
    const schema = z.object({
      preset: z.enum(THEME_PRESETS_AUTORISES as unknown as [string, ...string[]]),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Preset inconnu.",
        details: parsed.error.flatten(),
        presetsDisponibles: THEME_PRESETS_AUTORISES,
      });
    }

    const avant = await getSiteSetting();
    if (avant.themePreset === parsed.data.preset) {
      /* Idempotent : poser la même valeur n'est pas une erreur, c'est l'intention
         même d'un orchestrateur qui réapplique une config déclarative. On ne
         réécrit rien (pas de bruit dans l'AuditLog) et on sort. */
      return { preset: avant.themePreset, inchange: true };
    }

    const apres = await prisma.siteSetting.update({
      where: { id: SINGLETON_ID },
      data: { themePreset: parsed.data.preset },
      select: { themePreset: true },
    });
    await logAdminAction(request.auth!.sub, "UPDATE_SITE_THEME", "SiteSetting", SINGLETON_ID, {
      from: avant.themePreset,
      to: apres.themePreset,
    });
    return { preset: apres.themePreset, inchange: false };
  });

  /** Référentiel pour les listes déroulantes de l'admin (devises + pays d'IBAN). */
  app.get("/api/admin/site/currencies", async () => ({
    devises: SUPPORTED_CURRENCIES,
    paysIban: SUPPORTED_IBAN_COUNTRIES,
    note: "Le changement de devise ne convertit aucun montant : c'est une étiquette, pas un taux de change.",
  }));

  app.put("/api/admin/site/settings", async (request, reply) => {
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const avant = await getSiteSetting(); // garantit l'existence de la ligne
    const updated = await prisma.siteSetting.update({
      where: { id: SINGLETON_ID },
      data: { ...parsed.data, updatedById: request.auth!.sub },
    });
    await logAdminAction(request.auth!.sub, "UPDATE_SITE_SETTINGS", "SiteSetting", SINGLETON_ID, {
      champs: Object.keys(parsed.data),
      ...(parsed.data.accountPrefix !== undefined
        ? {
            ancienPrefixeCompte: avant.accountPrefix,
            nouveauPrefixeCompte: parsed.data.accountPrefix,
          }
        : {}),
    });

    // Le changement de préfixe ne vaut QUE pour les comptes futurs : on le dit
    // explicitement pour qu'aucun administrateur n'attende une renumérotation.
    const prefixeChange =
      parsed.data.accountPrefix !== undefined && parsed.data.accountPrefix !== avant.accountPrefix;

    return {
      ...sansSecrets(updated),
      /* Recalculé sur la ligne QUI VIENT D'ÊTRE ÉCRITE : c'est le moment où un
         logoUrl inexistant est accepté, et donc le moment de le dire — sans
         attendre un rechargement de l'écran. L'enregistrement n'est pas refusé
         pour autant : le fichier peut être téléversé juste après, et un refus
         empêcherait de corriger une adresse en deux temps. */
      diagnosticVisuels: await diagnosticVisuels(updated),
      ...(prefixeChange
        ? {
            message:
              `Préfixe des numéros de compte changé de « ${avant.accountPrefix} » en « ${updated.accountPrefix} ». ` +
              `Ce préfixe s'applique UNIQUEMENT aux comptes créés ensuite : aucun compte existant n'est renuméroté ` +
              `(les bénéficiaires enregistrés et les notes du registre citent les anciens numéros).`,
            accountPrefixApplique: "COMPTES_FUTURS_UNIQUEMENT",
          }
        : {}),
    };
  });

  /* ═══════════════════════════════════════════════════════════════════════
     NOTIFICATIONS TELEGRAM

     Le jeton du bot ne ressort JAMAIS d'ici : ni en clair, ni chiffré. L'écran
     d'administration n'a besoin que de savoir s'il est branché, et de reconnaître
     lequel — d'où les quatre derniers caractères, et rien de plus.
     ═══════════════════════════════════════════════════════════════════════ */

  const telegramSchema = z.object({
    /// Chaîne vide = « effacer le jeton » (débranchement volontaire).
    botToken: z.string().trim().max(200).optional(),
    chatId: z.string().trim().max(120).optional(),
    enabled: z.boolean().optional(),
    events: z.record(z.boolean()).optional(),
  });

  const testSchema = z.object({
    botToken: z.string().trim().max(200).optional(),
    chatId: z.string().trim().max(120).optional(),
  });

  const AVERTISSEMENT_TELEGRAM =
    "Les messages contiennent des données de vos clients (noms, montants) et transitent par " +
    "les serveurs de Telegram, hors de l'infrastructure de la banque. N'activez cette fonction " +
    "que si vous acceptez cette sortie de données.";

  /** Les quatre derniers caractères du jeton, pour le reconnaître sans le révéler. */
  function apercuJeton(chiffre: string | null): string | null {
    const clair = decryptSecret(chiffre);
    if (!clair) return null;
    return clair.length <= 4 ? "••••" : `••••${clair.slice(-4)}`;
  }

  /** État complet des interrupteurs : le catalogue, résolu avec les choix de l'admin. */
  function etatEvenements(brut: unknown) {
    const choix: Record<string, boolean> =
      brut && typeof brut === "object" && !Array.isArray(brut)
        ? (brut as Record<string, boolean>)
        : {};
    return TELEGRAM_EVENEMENTS.map((e) => ({
      cle: e.cle,
      libelle: e.libelle,
      emoji: e.emoji,
      // Absent = actif : ajouter un événement au catalogue l'active d'office.
      actif: choix[e.cle] !== false,
    }));
  }

  app.get("/api/admin/site/telegram", async () => {
    const setting = await getSiteSetting();
    const jetonPresent = Boolean(decryptSecret(setting.telegramBotTokenEncrypted));
    return {
      enabled: setting.telegramEnabled,
      chatId: setting.telegramChatId,
      /// « configuré » : un jeton est enregistré ET déchiffrable avec la clé actuelle.
      configure: jetonPresent,
      jetonEnregistre: jetonPresent,
      apercuJeton: apercuJeton(setting.telegramBotTokenEncrypted),
      /// Un jeton illisible (clé de chiffrement changée) doit se voir : sinon
      /// l'admin croit la fonction branchée alors que rien ne partira jamais.
      jetonIllisible: Boolean(setting.telegramBotTokenEncrypted) && !jetonPresent,
      evenements: etatEvenements(setting.telegramEvents),
      avertissement: AVERTISSEMENT_TELEGRAM,
    };
  });

  app.put("/api/admin/site/telegram", async (request, reply) => {
    const parsed = telegramSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { botToken, chatId, enabled, events } = parsed.data;

    const avant = await getSiteSetting();
    // Forme « unchecked » : on pose updatedById directement, comme le fait déjà
    // la mise à jour des réglages généraux.
    const data: Prisma.SiteSettingUncheckedUpdateInput = {};
    const champs: string[] = [];

    if (botToken !== undefined) {
      champs.push("botToken");
      if (botToken === "") {
        data.telegramBotTokenEncrypted = null;
      } else {
        // Un jeton de bot a toujours la forme <identifiant>:<clé>. Refuser tout de
        // suite évite le grand classique : coller l'identifiant de conversation ici.
        if (!botToken.includes(":")) {
          return reply.code(400).send({
            error:
              "Ce jeton n'a pas la forme attendue. Un jeton de bot ressemble à " +
              "« 123456789:AAF... » : il contient toujours un deux-points. " +
              "L'identifiant de conversation, lui, se saisit dans le champ du dessous.",
          });
        }
        data.telegramBotTokenEncrypted = encryptSecret(botToken);
      }
    }

    if (chatId !== undefined) {
      champs.push("chatId");
      data.telegramChatId = chatId === "" ? null : chatId;
    }

    if (events !== undefined) {
      champs.push("events");
      // On ne conserve que les clés du catalogue : une entrée inventée par un
      // appelant ne doit pas s'installer durablement dans la configuration.
      const propre: Record<string, boolean> = {};
      for (const [cle, valeur] of Object.entries(events)) {
        if (estEvenementConnu(cle)) propre[cle] = valeur;
      }
      data.telegramEvents = propre;
    }

    if (enabled !== undefined) {
      champs.push("enabled");
      // Activer sans jeton ni destination donnerait un interrupteur « allumé »
      // qui n'envoie rien : on le dit plutôt que de le laisser croire.
      if (enabled) {
        const jetonFinal =
          botToken !== undefined
            ? botToken
            : (decryptSecret(avant.telegramBotTokenEncrypted) ?? "");
        const destinationFinale = chatId !== undefined ? chatId : (avant.telegramChatId ?? "");
        if (!jetonFinal || !destinationFinale) {
          return reply.code(400).send({
            error:
              "Impossible d'activer les notifications : il manque " +
              (!jetonFinal ? "le jeton du bot" : "") +
              (!jetonFinal && !destinationFinale ? " et " : "") +
              (!destinationFinale ? "l'identifiant de conversation" : "") +
              ". Renseignez-les d'abord, puis activez.",
          });
        }
      }
      data.telegramEnabled = enabled;
    }

    if (champs.length === 0) {
      return reply.code(400).send({ error: "Aucune modification fournie." });
    }

    const updated = await prisma.siteSetting.update({
      where: { id: SINGLETON_ID },
      data: { ...data, updatedById: request.auth!.sub },
    });

    // Le meta d'audit porte les CHAMPS touchés, jamais la valeur du jeton.
    await logAdminAction(
      request.auth!.sub,
      "UPDATE_TELEGRAM_SETTINGS",
      "SiteSetting",
      SINGLETON_ID,
      {
        champs,
        jetonRemplace: botToken !== undefined && botToken !== "",
        jetonEfface: botToken === "",
        actif: updated.telegramEnabled,
      }
    );

    return {
      message: updated.telegramEnabled
        ? "Configuration Telegram enregistrée. Les alertes sont actives."
        : "Configuration Telegram enregistrée. Les alertes restent désactivées.",
      enabled: updated.telegramEnabled,
      chatId: updated.telegramChatId,
      configure: Boolean(decryptSecret(updated.telegramBotTokenEncrypted)),
      apercuJeton: apercuJeton(updated.telegramBotTokenEncrypted),
      evenements: etatEvenements(updated.telegramEvents),
      avertissement: AVERTISSEMENT_TELEGRAM,
    };
  });

  /**
   * Message d'essai. Répond TOUJOURS en 200 avec le résultat réel : l'erreur de
   * Telegram (« chat not found », « Unauthorized ») est l'information utile, elle
   * ne doit pas être remplacée par un code d'erreur HTTP générique.
   */
  app.post("/api/admin/site/telegram/test", async (request, reply) => {
    const parsed = testSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const setting = await getSiteSetting();
    // On teste ce qui est enregistré, sauf si l'admin fournit des valeurs à
    // l'essai (pour vérifier un jeton AVANT de l'enregistrer).
    const jeton = parsed.data.botToken || decryptSecret(setting.telegramBotTokenEncrypted) || "";
    const destination = parsed.data.chatId || setting.telegramChatId || "";
    const marque = `${setting.brandPrefix}${setting.brandSuffix}`.trim() || "OpenBanking";

    const resultat = await testerTelegram(jeton, destination, marque);

    await logAdminAction(request.auth!.sub, "TEST_TELEGRAM", "SiteSetting", SINGLETON_ID, {
      reussi: resultat.ok,
      // La description vient de Telegram et ne contient pas le jeton (testerTelegram
      // masque de toute façon toute forme de jeton avant de la renvoyer).
      detail: resultat.description ?? null,
    });

    return {
      ok: resultat.ok,
      message: resultat.ok
        ? "Message d'essai envoyé. S'il n'apparaît pas dans la conversation, l'identifiant ne correspond pas à celle-ci."
        : "Telegram a refusé l'envoi.",
      description: resultat.description ?? null,
      status: resultat.status ?? null,
    };
  });

  // ── Diapositives du hero ───────────────────────────────
  app.get("/api/admin/site/slides", async () =>
    prisma.heroSlide.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }] })
  );

  app.post("/api/admin/site/slides", async (request, reply) => {
    const parsed = slideSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const last = await prisma.heroSlide.findFirst({ orderBy: { position: "desc" } });
    const slide = await prisma.heroSlide.create({
      data: { ...parsed.data, position: parsed.data.position ?? (last ? last.position + 1 : 0) },
    });
    await logAdminAction(request.auth!.sub, "CREATE_HERO_SLIDE", "HeroSlide", slide.id);
    return reply.code(201).send(slide);
  });

  app.put("/api/admin/site/slides/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = slideSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const existing = await prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Diapositive introuvable" });

    const slide = await prisma.heroSlide.update({ where: { id }, data: parsed.data });
    await logAdminAction(request.auth!.sub, "UPDATE_HERO_SLIDE", "HeroSlide", id);
    return slide;
  });

  app.delete("/api/admin/site/slides/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Diapositive introuvable" });

    await prisma.heroSlide.delete({ where: { id } });
    await logAdminAction(request.auth!.sub, "DELETE_HERO_SLIDE", "HeroSlide", id);
    return { message: "Diapositive supprimée" };
  });

  // ── Images de section ──────────────────────────────────
  app.get("/api/admin/site/images", async (request) => {
    const { section } = request.query as { section?: string };
    return prisma.siteImage.findMany({
      where: section ? { section } : undefined,
      orderBy: [{ section: "asc" }, { position: "asc" }, { id: "asc" }],
    });
  });

  app.post("/api/admin/site/images", async (request, reply) => {
    const parsed = imageSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const section = parsed.data.section ?? "gallery";
    const last = await prisma.siteImage.findFirst({
      where: { section },
      orderBy: { position: "desc" },
    });
    const image = await prisma.siteImage.create({
      data: {
        ...parsed.data,
        section,
        position: parsed.data.position ?? (last ? last.position + 1 : 0),
      },
    });
    await logAdminAction(request.auth!.sub, "CREATE_SITE_IMAGE", "SiteImage", image.id);
    return reply.code(201).send(image);
  });

  app.put("/api/admin/site/images/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = imageSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const existing = await prisma.siteImage.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Image introuvable" });

    const image = await prisma.siteImage.update({ where: { id }, data: parsed.data });
    await logAdminAction(request.auth!.sub, "UPDATE_SITE_IMAGE", "SiteImage", id);
    return image;
  });

  app.delete("/api/admin/site/images/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.siteImage.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Image introuvable" });

    await prisma.siteImage.delete({ where: { id } });
    await logAdminAction(request.auth!.sub, "DELETE_SITE_IMAGE", "SiteImage", id);
    return { message: "Image supprimée" };
  });

  // ── Médiathèque ────────────────────────────────────────
  app.get("/api/admin/site/media", async () =>
    prisma.mediaAsset.findMany({ orderBy: { uploadedAt: "desc" }, take: 200 })
  );

  app.post("/api/admin/site/media", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Envoi multipart attendu (champ « file »)." });
    }
    const file = await request.file({ limits: { fileSize: MAX_UPLOAD_BYTES } });
    if (!file) return reply.code(400).send({ error: "Aucun fichier reçu." });

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_UPLOAD_BYTES / 1024 / 1024} Mo).` });
    }
    if (file.file.truncated) {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_UPLOAD_BYTES / 1024 / 1024} Mo).` });
    }

    try {
      const stored = await storeUpload(file.filename, file.mimetype, buffer);
      const asset = await prisma.mediaAsset.create({
        data: {
          filename: stored.filename,
          url: stored.url,
          mimeType: file.mimetype,
          sizeBytes: stored.sizeBytes,
          uploadedById: request.auth!.sub,
        },
      });
      await logAdminAction(request.auth!.sub, "UPLOAD_MEDIA", "MediaAsset", asset.id, {
        filename: stored.filename,
      });
      return reply.code(201).send(asset);
    } catch (err) {
      if (err instanceof UploadError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.delete("/api/admin/site/media/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const asset = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!asset) return reply.code(404).send({ error: "Média introuvable" });

    // Refuse la suppression tant que le média est référencé quelque part.
    const [slides, images, setting, banques] = await Promise.all([
      prisma.heroSlide.count({ where: { imageUrl: asset.url } }),
      prisma.siteImage.count({ where: { imageUrl: asset.url } }),
      getSiteSetting(),
      prisma.bank.count({ where: { OR: [{ logoUrl: asset.url }, { faviconUrl: asset.url }] } }),
    ]);
    const usedInBranding = [setting.logoUrl, setting.cardLogoUrl, setting.faviconUrl].includes(
      asset.url
    );
    if (slides > 0 || images > 0 || usedInBranding || banques > 0) {
      return reply.code(409).send({
        error: "Ce média est encore utilisé sur le site. Retirez-le d'abord de son emplacement.",
        utilisePar: { diapositives: slides, images: images, identite: usedInBranding, banques },
      });
    }

    await prisma.mediaAsset.delete({ where: { id } });
    await deleteUploadFile(asset.url);
    await logAdminAction(request.auth!.sub, "DELETE_MEDIA", "MediaAsset", id, {
      filename: asset.filename,
    });
    return { message: "Média supprimé" };
  });
}
