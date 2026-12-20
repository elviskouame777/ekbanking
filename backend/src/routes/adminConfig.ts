import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { getSiteSetting, SINGLETON_ID } from "../lib/siteConfig.js";
import { encryptSecret, decryptSecret } from "../lib/crypto.js";
import {
  EMAIL_MODELES,
  decrireConfigSmtp,
  envoyerEmail,
  envoyerEmailEssai,
  estModeleConnu,
  evenementEmailActif,
  invaliderCacheSmtp,
  modeleCatalogue,
  rendreModele,
  variablesDuModele,
  variablesExemple,
  variablesRequisesAbsentes,
} from "../lib/mailer.js";

/**
 * CONFIGURATION DES ENVOIS (back-office → « Configuration »)
 * ─────────────────────────────────────────────────────────────────────────────
 * Trois choses se règlent ici : le serveur SMTP qui sert TOUS les envois, les
 * interrupteurs par type d'e-mail, et les modèles d'e-mails.
 *
 * Les conventions sont celles de l'onglet Telegram (routes/adminSite.ts) :
 *
 *   • le secret — ici le mot de passe SMTP — est chiffré en base et ne ressort
 *     JAMAIS de l'API, ni en clair ni chiffré. L'écran n'a besoin que de savoir
 *     qu'il y en a un ;
 *   • un champ de mot de passe VIDE veut dire « ne change pas ». L'effacement se
 *     demande explicitement (effacerMotDePasse: true) ;
 *   • le bouton d'essai remonte l'erreur RÉELLE du serveur d'envoi — c'est la
 *     seule information qui dépanne l'administrateur — et répond toujours 200 ;
 *   • un interrupteur par type d'e-mail, pour ne pas noyer les clients ni étaler
 *     leur activité bancaire dans leur boîte ;
 *   • rien de ce qui se passe ici ne peut faire échouer une opération bancaire.
 */

// ─────────────────────────────────────────────────────────────
// Schémas d'entrée
// ─────────────────────────────────────────────────────────────

/** Texte facultatif : la chaîne vide vaut « efface cette valeur » (elle n'est pas un secret). */
const texteEffacable = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim())
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

const smtpSchema = z.object({
  host: texteEffacable(200),
  /// null = « revenir au port déduit du mode TLS » (465 ou 587).
  port: z.number().int().min(1).max(65535).nullable().optional(),
  secure: z.boolean().optional(),
  user: texteEffacable(200),
  /**
   * Mot de passe. Une chaîne VIDE (ou l'absence du champ) laisse le mot de passe
   * enregistré INCHANGÉ : sans cette règle, rouvrir l'écran et enregistrer une
   * autre modification effacerait silencieusement le mot de passe, puisque le
   * champ revient toujours vide (l'API ne le renvoie jamais).
   */
  password: z.string().max(400).optional(),
  /// Seul moyen d'effacer le mot de passe : une demande EXPLICITE.
  effacerMotDePasse: z.boolean().optional(),
  fromEmail: z
    .string()
    .max(200)
    .transform((v) => v.trim())
    .refine(
      (v) => v === "" || z.string().email().safeParse(v).success,
      "Adresse expéditrice invalide"
    )
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional(),
  fromName: texteEffacable(120),
  enabled: z.boolean().optional(),
  /// Interrupteurs par type d'e-mail : { "virement_execute": false, ... }.
  events: z.record(z.boolean()).optional(),
});

const destinataireSchema = z.object({
  destinataire: z.string().trim().toLowerCase().email("Adresse de destination invalide"),
});

const modeleSchema = z.object({
  sujet: z.string().trim().min(1).max(240).optional(),
  corpsHtml: z.string().max(40_000).optional(),
  actif: z.boolean().optional(),
});

const apercuSchema = z.object({
  /// Permet de prévisualiser une saisie EN COURS, avant enregistrement.
  sujet: z.string().max(240).optional(),
  corpsHtml: z.string().max(40_000).optional(),
  variables: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
});

const essaiModeleSchema = destinataireSchema.extend({
  sujet: z.string().max(240).optional(),
  corpsHtml: z.string().max(40_000).optional(),
});

const AVERTISSEMENT_SMTP =
  "Ces réglages servent TOUS les e-mails envoyés aux clients. La configuration saisie ici " +
  "l'emporte sur les variables d'environnement SMTP_*, qui restent le repli tant que " +
  "l'interrupteur ci-dessus est éteint ou qu'aucun serveur n'est renseigné.";

export async function adminConfigRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /* ═══════════════════════════════════════════════════════════════════════
     ENVOI D'E-MAILS (SMTP)
     ═══════════════════════════════════════════════════════════════════════ */

  /** Normalise la colonne emailEvents (les clés hors catalogue sont ignorées). */
  function choixEvenements(brut: unknown): Record<string, boolean> {
    const sortie: Record<string, boolean> = {};
    if (!brut || typeof brut !== "object" || Array.isArray(brut)) return sortie;
    for (const [cle, valeur] of Object.entries(brut as Record<string, unknown>)) {
      if (typeof valeur === "boolean" && estModeleConnu(cle)) sortie[cle] = valeur;
    }
    return sortie;
  }

  /** État complet des interrupteurs : le catalogue, résolu avec les choix de l'admin. */
  function etatEvenements(brut: unknown) {
    const choix = choixEvenements(brut);
    return EMAIL_MODELES.map((m) => ({
      cle: m.cle,
      libelle: m.libelle,
      description: m.description,
      actif: evenementEmailActif(choix, m.cle),
      /// Un modèle essentiel ne se débraye pas : sans lui un parcours est cassé.
      verrouille: m.essentiel,
    }));
  }

  /** Réponse commune à GET et PUT. NE CONTIENT JAMAIS LE MOT DE PASSE. */
  async function etatSmtp(setting: {
    smtpEnabled: boolean;
    smtpHost: string | null;
    smtpPort: number | null;
    smtpSecure: boolean;
    smtpUser: string | null;
    smtpPasswordEncrypted: string | null;
    smtpFromEmail: string | null;
    smtpFromName: string | null;
    emailEvents: unknown;
  }) {
    const motDePasseLisible = Boolean(decryptSecret(setting.smtpPasswordEncrypted));
    return {
      enabled: setting.smtpEnabled,
      host: setting.smtpHost,
      port: setting.smtpPort,
      secure: setting.smtpSecure,
      user: setting.smtpUser,
      fromEmail: setting.smtpFromEmail,
      fromName: setting.smtpFromName,
      /// Le seul renseignement donné sur le mot de passe : son existence.
      motDePasseEnregistre: motDePasseLisible,
      /// Un mot de passe illisible (clé CARD_ENCRYPTION_KEY changée) doit se voir :
      /// sinon l'admin croit la fonction branchée alors que rien ne partira.
      motDePasseIllisible: Boolean(setting.smtpPasswordEncrypted) && !motDePasseLisible,
      /// Ce que le serveur utilisera RÉELLEMENT (base, ou repli environnement).
      effectif: await decrireConfigSmtp(),
      evenements: etatEvenements(setting.emailEvents),
      avertissement: AVERTISSEMENT_SMTP,
    };
  }

  app.get("/api/admin/config/smtp", async () => etatSmtp(await getSiteSetting()));

  app.put("/api/admin/config/smtp", async (request, reply) => {
    const parsed = smtpSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const d = parsed.data;

    const avant = await getSiteSetting();
    const data: Prisma.SiteSettingUncheckedUpdateInput = {};
    const champs: string[] = [];

    if (d.host !== undefined) {
      champs.push("host");
      data.smtpHost = d.host;
    }
    if (d.port !== undefined) {
      champs.push("port");
      data.smtpPort = d.port;
    }
    if (d.secure !== undefined) {
      champs.push("secure");
      data.smtpSecure = d.secure;
    }
    if (d.user !== undefined) {
      champs.push("user");
      data.smtpUser = d.user;
    }
    if (d.fromEmail !== undefined) {
      champs.push("fromEmail");
      data.smtpFromEmail = d.fromEmail;
    }
    if (d.fromName !== undefined) {
      champs.push("fromName");
      data.smtpFromName = d.fromName;
    }

    // ── Mot de passe ────────────────────────────────────────
    // Vide ou absent = inchangé. L'effacement se demande explicitement.
    let motDePasseRemplace = false;
    let motDePasseEfface = false;
    if (d.effacerMotDePasse === true) {
      data.smtpPasswordEncrypted = null;
      motDePasseEfface = true;
      champs.push("password");
    } else if (d.password !== undefined && d.password !== "") {
      data.smtpPasswordEncrypted = encryptSecret(d.password);
      motDePasseRemplace = true;
      champs.push("password");
    }

    if (d.events !== undefined) {
      champs.push("events");
      // On ne conserve que les clés du catalogue : une entrée inventée par un
      // appelant ne doit pas s'installer durablement dans la configuration.
      // Un modèle essentiel n'est pas débrayable : sa clé est ignorée.
      const propre: Record<string, boolean> = {};
      for (const [cle, valeur] of Object.entries(d.events)) {
        if (!estModeleConnu(cle)) continue;
        if (modeleCatalogue(cle)?.essentiel) continue;
        propre[cle] = valeur;
      }
      data.emailEvents = propre;
    }

    // ── Cohérence de l'activation ───────────────────────────
    if (d.enabled !== undefined) {
      champs.push("enabled");
      if (d.enabled) {
        const hostFinal = d.host !== undefined ? d.host : avant.smtpHost;
        const fromFinal = d.fromEmail !== undefined ? d.fromEmail : avant.smtpFromEmail;
        if (!hostFinal || !fromFinal) {
          return reply.code(400).send({
            error:
              "Impossible d'activer l'envoi : il manque " +
              (!hostFinal ? "le serveur d'envoi" : "") +
              (!hostFinal && !fromFinal ? " et " : "") +
              (!fromFinal ? "l'adresse expéditrice" : "") +
              ". Renseignez-les d'abord, puis activez.",
          });
        }

        // Un identifiant sans mot de passe est une configuration à moitié saisie :
        // elle échouerait à l'authentification à chaque envoi.
        const userFinal = d.user !== undefined ? d.user : avant.smtpUser;
        const motDePasseFinal = motDePasseEfface
          ? null
          : motDePasseRemplace
            ? "présent"
            : decryptSecret(avant.smtpPasswordEncrypted);
        if (userFinal && !motDePasseFinal) {
          return reply.code(400).send({
            error:
              "Un identifiant SMTP est renseigné sans mot de passe : l'authentification " +
              "échouerait à chaque envoi. Saisissez le mot de passe, ou effacez l'identifiant " +
              "pour un envoi sans authentification.",
          });
        }
      }
      data.smtpEnabled = d.enabled;
    }

    if (champs.length === 0) {
      return reply.code(400).send({ error: "Aucune modification fournie." });
    }

    const updated = await prisma.siteSetting.update({
      where: { id: SINGLETON_ID },
      data: { ...data, updatedById: request.auth!.sub },
    });

    // ⚠️ Le transporteur nodemailer est mémorisé : sans cette invalidation, le
    // serveur continuerait d'utiliser les anciens réglages jusqu'au redémarrage.
    invaliderCacheSmtp();

    // Le meta d'audit porte les CHAMPS touchés, JAMAIS la valeur du mot de passe.
    await logAdminAction(request.auth!.sub, "UPDATE_SMTP_CONFIG", "SiteSetting", SINGLETON_ID, {
      champs,
      motDePasseRemplace,
      motDePasseEfface,
      actif: updated.smtpEnabled,
      host: updated.smtpHost,
      port: updated.smtpPort,
    });

    return {
      message: updated.smtpEnabled
        ? "Configuration d'envoi enregistrée. Les e-mails partiront par ce serveur."
        : "Configuration d'envoi enregistrée. L'envoi par ce serveur reste désactivé " +
          "(les variables d'environnement SMTP_* servent de repli).",
      ...(await etatSmtp(updated)),
    };
  });

  /**
   * E-mail d'essai. Répond TOUJOURS 200 avec le résultat réel : l'erreur du
   * serveur d'envoi (« Invalid login », « connexion refusée », délai dépassé) est
   * l'information utile, elle ne doit pas être remplacée par un code HTTP générique.
   *
   * L'essai porte sur la configuration ENREGISTRÉE : enregistrez d'abord, testez
   * ensuite. Le mot de passe ne transite donc pas une seconde fois sur le réseau.
   */
  app.post("/api/admin/config/smtp/test", async (request, reply) => {
    const parsed = destinataireSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const etat = await decrireConfigSmtp();
    const resultat = await envoyerEmailEssai(parsed.data.destinataire);

    // ⚠️ Le MOTIF détaillé n'est PAS journalisé : il dérive du message d'erreur
    // de nodemailer, qui recopie la réponse du serveur distant — laquelle peut
    // contenir la commande AUTH fautive, c'est-à-dire le mot de passe en base64.
    // Le masquage de lib/mailer le neutralise, mais une table permanente que
    // personne ne purge n'est pas l'endroit où parier là-dessus. Le détail a sa
    // place dans la réponse HTTP éphémère ci-dessous, pas dans AuditLog.
    await logAdminAction(request.auth!.sub, "TEST_SMTP", "SiteSetting", SINGLETON_ID, {
      destinataire: parsed.data.destinataire,
      reussi: resultat.envoye,
      source: etat.source,
      code: resultat.code ?? null,
    });

    return {
      ok: resultat.envoye,
      message: resultat.envoye
        ? "Message d'essai envoyé. S'il n'arrive pas, regardez les courriers indésirables du destinataire."
        : "Le serveur d'envoi a refusé le message.",
      raison: resultat.raison ?? null,
      source: etat.source,
      effectif: etat,
    };
  });

  /* ═══════════════════════════════════════════════════════════════════════
     MODÈLES D'E-MAILS
     ═══════════════════════════════════════════════════════════════════════ */

  /** Fusion catalogue + base : le catalogue donne la liste et l'aide, la base le texte. */
  function composerModele(
    reference: (typeof EMAIL_MODELES)[number],
    ligne: {
      sujet: string;
      corpsHtml: string;
      actif: boolean;
      libelle: string;
      updatedAt: Date;
    } | null,
    choix: Record<string, boolean>
  ) {
    return {
      cle: reference.cle,
      libelle: ligne?.libelle ?? reference.libelle,
      description: reference.description,
      sujet: ligne?.sujet ?? reference.sujet,
      corpsHtml: ligne?.corpsHtml ?? reference.corpsHtml,
      actif: ligne?.actif ?? true,
      /// Modèle indispensable au parcours : ni désactivable, ni débrayable.
      essentiel: reference.essentiel,
      /// Vrai tant qu'aucune ligne n'existe en base (texte livré par défaut).
      parDefaut: ligne === null,
      /// Interrupteur d'événement (onglet « Envoi d'e-mails »).
      envoiActif: evenementEmailActif(choix, reference.cle),
      updatedAt: ligne?.updatedAt ?? null,
      variables: variablesDuModele(reference.cle),
      /// Variables sans lesquelles l'enregistrement est refusé (l'écran les signale).
      variablesRequises: reference.variablesRequises,
    };
  }

  app.get("/api/admin/config/templates", async () => {
    const [setting, lignes] = await Promise.all([
      getSiteSetting(),
      prisma.emailTemplate.findMany(),
    ]);
    const choix = choixEvenements(setting.emailEvents);
    const parCle = new Map(lignes.map((l) => [l.cle, l]));

    return {
      modeles: EMAIL_MODELES.map((m) => composerModele(m, parCle.get(m.cle) ?? null, choix)),
      aide:
        "Les variables s'écrivent {{nom}} et sont remplacées par du texte échappé : un nom de " +
        "client contenant des chevrons ne peut pas injecter de balise. Le corps est du HTML " +
        'simple (<p>, <h1>, <ul>, <a>) ; un lien portant class="bouton" devient le bouton de la banque.',
    };
  });

  app.put("/api/admin/config/templates/:cle", async (request, reply) => {
    const { cle } = request.params as { cle: string };
    const reference = modeleCatalogue(cle);
    if (!reference) return reply.code(404).send({ error: "Modèle d'e-mail inconnu" });

    const parsed = modeleSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const d = parsed.data;

    if (d.sujet === undefined && d.corpsHtml === undefined && d.actif === undefined) {
      return reply.code(400).send({ error: "Aucune modification fournie." });
    }
    if (d.actif === false && reference.essentiel) {
      return reply.code(400).send({
        error:
          `Le modèle « ${reference.libelle} » ne peut pas être désactivé : sans lui, ` +
          `aucun client ne peut confirmer son adresse et l'inscription reste bloquée.`,
      });
    }
    if (d.corpsHtml !== undefined && d.corpsHtml.trim() === "") {
      return reply.code(400).send({ error: "Le corps du message ne peut pas être vide." });
    }

    const existant = await prisma.emailTemplate.findUnique({ where: { cle } });

    /**
     * ⚠️ La protection « modèle essentiel » (interdiction de désactiver) se
     * contournait en supprimant simplement {{lien}} du corps : le courrier
     * partait alors sans lien de confirmation, et plus aucun client ne pouvait
     * valider son adresse — sans le moindre avertissement. On exige donc la
     * présence des variables déclarées indispensables par le catalogue.
     * Le contrôle porte sur le corps qui sera EFFECTIVEMENT enregistré : celui
     * fourni, ou à défaut celui déjà en base, ou à défaut celui du catalogue.
     */
    const corpsFinal = d.corpsHtml ?? existant?.corpsHtml ?? reference.corpsHtml;
    const absentes = variablesRequisesAbsentes(cle, corpsFinal);
    if (absentes.length > 0) {
      return reply.code(400).send({
        error:
          `Ce modèle ne peut pas être enregistré sans ` +
          `${absentes.map((v) => `{{${v}}}`).join(", ")} : sans cette variable, le client reçoit ` +
          `un message sans lien de confirmation et ne peut plus valider son adresse.`,
      });
    }
    const ligne = await prisma.emailTemplate.upsert({
      where: { cle },
      create: {
        cle,
        libelle: reference.libelle,
        sujet: d.sujet ?? reference.sujet,
        corpsHtml: d.corpsHtml ?? reference.corpsHtml,
        actif: d.actif ?? true,
        updatedById: request.auth!.sub,
      },
      update: {
        ...(d.sujet !== undefined ? { sujet: d.sujet } : {}),
        ...(d.corpsHtml !== undefined ? { corpsHtml: d.corpsHtml } : {}),
        ...(d.actif !== undefined ? { actif: d.actif } : {}),
        updatedById: request.auth!.sub,
      },
    });

    await logAdminAction(request.auth!.sub, "UPDATE_EMAIL_TEMPLATE", "EmailTemplate", ligne.id, {
      cle,
      cree: existant === null,
      champs: Object.keys(d),
      actif: ligne.actif,
    });

    const setting = await getSiteSetting();
    return {
      message: "Modèle enregistré.",
      modele: composerModele(reference, ligne, choixEvenements(setting.emailEvents)),
    };
  });

  /**
   * Remise au texte livré par défaut. Supprime la personnalisation : le modèle
   * repart du catalogue (lib/mailer.ts).
   */
  app.post("/api/admin/config/templates/:cle/reinitialiser", async (request, reply) => {
    const { cle } = request.params as { cle: string };
    const reference = modeleCatalogue(cle);
    if (!reference) return reply.code(404).send({ error: "Modèle d'e-mail inconnu" });

    const ligne = await prisma.emailTemplate.upsert({
      where: { cle },
      create: {
        cle,
        libelle: reference.libelle,
        sujet: reference.sujet,
        corpsHtml: reference.corpsHtml,
        actif: true,
        updatedById: request.auth!.sub,
      },
      update: {
        libelle: reference.libelle,
        sujet: reference.sujet,
        corpsHtml: reference.corpsHtml,
        actif: true,
        updatedById: request.auth!.sub,
      },
    });

    await logAdminAction(request.auth!.sub, "RESET_EMAIL_TEMPLATE", "EmailTemplate", ligne.id, {
      cle,
    });

    const setting = await getSiteSetting();
    return {
      message: "Modèle remis à son texte d'origine.",
      modele: composerModele(reference, ligne, choixEvenements(setting.emailEvents)),
    };
  });

  /**
   * Aperçu : rend le modèle avec des variables d'exemple, SANS RIEN ENVOYER.
   *
   * ⚠️ La réponse contient du HTML rédigé par un administrateur. Le back-office
   * doit l'afficher dans une <iframe sandbox> et JAMAIS par innerHTML : sinon un
   * modèle mal saisi exécuterait du script dans la page d'administration.
   */
  app.post("/api/admin/config/templates/:cle/preview", async (request, reply) => {
    const { cle } = request.params as { cle: string };
    const reference = modeleCatalogue(cle);
    if (!reference) return reply.code(404).send({ error: "Modèle d'e-mail inconnu" });

    const parsed = apercuSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const ligne = await prisma.emailTemplate.findUnique({ where: { cle } });
    const sujet = parsed.data.sujet ?? ligne?.sujet ?? reference.sujet;
    const corps = parsed.data.corpsHtml ?? ligne?.corpsHtml ?? reference.corpsHtml;

    const variables: Record<string, unknown> = { ...variablesExemple(cle) };
    for (const [k, v] of Object.entries(parsed.data.variables ?? {})) variables[k] = v;

    const rendu = await rendreModele(cle, sujet, corps, variables);
    // Prévenir AVANT l'enregistrement : l'aperçu ne listait que les variables
    // inconnues, jamais les variables attendues et absentes — or ce sont
    // celles-là qui cassent le parcours (voir le contrôle du PUT ci-dessus).
    const requisesAbsentes = variablesRequisesAbsentes(cle, corps);
    return {
      cle,
      sujet: rendu.sujet,
      html: rendu.html,
      text: rendu.text,
      variablesUtilisees: variables,
      variablesManquantes: rendu.variablesManquantes,
      variablesRequisesAbsentes: requisesAbsentes,
      avertissement:
        requisesAbsentes.length > 0
          ? `Ce texte ne peut pas être enregistré : il ne contient pas ` +
            `${requisesAbsentes.map((v) => `{{${v}}}`).join(", ")}. Sans cette variable, le client ` +
            `reçoit un message sans lien de confirmation et ne peut plus valider son adresse.`
          : null,
      note:
        "Aperçu uniquement : aucun e-mail n'a été envoyé. Affichez ce HTML dans une iframe " +
        "sandbox, jamais par innerHTML.",
    };
  });

  /**
   * Envoi d'essai d'un modèle, avec les variables d'exemple.
   * Court-circuite l'interrupteur par type (on teste une mise en page, pas un
   * réglage) et répond toujours 200 avec le résultat réel.
   */
  app.post("/api/admin/config/templates/:cle/test", async (request, reply) => {
    const { cle } = request.params as { cle: string };
    const reference = modeleCatalogue(cle);
    if (!reference) return reply.code(404).send({ error: "Modèle d'e-mail inconnu" });

    const parsed = essaiModeleSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const ligne = await prisma.emailTemplate.findUnique({ where: { cle } });
    const sujet = parsed.data.sujet ?? ligne?.sujet ?? reference.sujet;
    const corps = parsed.data.corpsHtml ?? ligne?.corpsHtml ?? reference.corpsHtml;

    const rendu = await rendreModele(cle, sujet, corps, variablesExemple(cle));
    const resultat = await envoyerEmail({
      to: parsed.data.destinataire,
      subject: `[ESSAI] ${rendu.sujet}`,
      html: rendu.html,
      text: rendu.text,
    });

    // Même règle qu'au-dessus : le code technique seulement, jamais le motif.
    await logAdminAction(
      request.auth!.sub,
      "TEST_EMAIL_TEMPLATE",
      "EmailTemplate",
      ligne?.id ?? cle,
      {
        cle,
        destinataire: parsed.data.destinataire,
        reussi: resultat.envoye,
        code: resultat.code ?? null,
      }
    );

    return {
      ok: resultat.envoye,
      message: resultat.envoye
        ? "Message d'essai envoyé avec des données d'exemple."
        : "Le serveur d'envoi a refusé le message.",
      raison: resultat.raison ?? null,
      sujet: rendu.sujet,
    };
  });
}
