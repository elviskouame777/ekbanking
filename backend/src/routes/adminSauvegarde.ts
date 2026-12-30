import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, requireAdminSudo, clearAuthCookies } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { encryptSecret } from "../lib/crypto.js";
import { oublierBanques } from "../lib/banques.js";
import { PRIVATE_DIR } from "../lib/storage.js";
import {
  DOSSIER_SECOURS,
  SauvegardeError,
  creerSauvegarde,
  dechiffrerSauvegarde,
  dossierTemporaire,
  restaurerSauvegarde,
  verifierVersion,
  type Manifeste,
} from "../lib/sauvegarde.js";
import {
  DropboxError,
  echangerCode,
  listerSauvegardes,
  nomDuCompte,
  preparerConnexion,
  telechargerFichier,
} from "../lib/dropbox.js";
import {
  accesDropbox,
  alerteSauvegarde,
  cleDropbox,
  codeDeRecuperation,
  lireReglages,
  modifierReglages,
  nomDeSauvegarde,
  origine,
  sauvegarderMaintenant,
} from "../lib/sauvegardeAuto.js";

/**
 * SAUVEGARDE ET RESTAURATION — réservé aux SUPERADMIN.
 *
 * Tout ce qui sort des données (télécharger, voir le code, connecter un compte)
 * ou en remplace (restaurer) passe aussi par le mode sudo.
 */

const MAX_SAUVEGARDE = 2 * 1024 * 1024 * 1024;
const DUREE_PREPARATION = 15 * 60_000;

const NOM_DE_FICHIER = z
  .string()
  .max(200)
  .regex(/^[\w.-]+\.obk$/);

/** Connexions Dropbox commencées, en attente du code recopié par l'administrateur. */
const connexions = new Map<string, { cle: string; verificateur: string; jusqua: number }>();
/** Sauvegardes déchiffrées et vérifiées, en attente de confirmation. */
const preparations = new Map<
  string,
  { admin: string; code: string; dossier: string; manifeste: Manifeste }
>();

async function oublierPreparation(id: string) {
  const preparation = preparations.get(id);
  preparations.delete(id);
  if (preparation) await fs.rm(preparation.dossier, { recursive: true, force: true });
}

async function superAdminSeulement(request: FastifyRequest, reply: FastifyReply) {
  const admin = await prisma.adminUser.findUnique({
    where: { id: request.auth!.sub },
    select: { role: true },
  });
  if (admin?.role !== "SUPERADMIN") {
    return reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
  }
}

function refuser(reply: FastifyReply, erreur: unknown) {
  if (erreur instanceof SauvegardeError) return reply.code(400).send({ error: erreur.message });
  if (erreur instanceof DropboxError) return reply.code(502).send({ error: erreur.message });
  throw erreur;
}

export async function adminSauvegardeRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);
  app.addHook("preHandler", superAdminSeulement);
  const sudo = { preHandler: requireAdminSudo };
  const journal = (request: FastifyRequest, action: string, meta?: Record<string, unknown>) =>
    logAdminAction(request.auth!.sub, action, "Backup", "installation", meta);

  app.get("/api/admin/system/backup", async () => {
    const r = await lireReglages();
    return {
      cle: (process.env.DROPBOX_APP_KEY ?? "").trim()
        ? "serveur"
        : r.dropboxAppKey
          ? "saisie"
          : null,
      connecte: !!r.dropboxRefreshTokenEncrypted,
      compte: r.dropboxAccount,
      autoEnabled: r.autoEnabled,
      intervalHours: r.intervalHours,
      derniere: r.lastSuccessAt
        ? { date: r.lastSuccessAt, nom: r.lastFileName, taille: r.lastSizeBytes }
        : null,
      erreur: r.lastError,
      alerte: alerteSauvegarde(r),
    };
  });

  app.patch("/api/admin/system/backup", sudo, async (request, reply) => {
    const corps = z
      .object({
        intervalHours: z.union([z.literal(6), z.literal(12), z.literal(24), z.literal(168)]),
        autoEnabled: z.boolean(),
      })
      .partial()
      .safeParse(request.body);
    if (!corps.success) return reply.code(400).send({ error: "Réglage non reconnu." });
    await lireReglages();
    await modifierReglages(corps.data);
    await journal(request, "BACKUP_SETTINGS", corps.data);
    return { ok: true };
  });

  /* ─────────────────────────── DROPBOX ─────────────────────────── */

  app.post("/api/admin/system/backup/dropbox/start", sudo, async (request, reply) => {
    const corps = z
      .object({
        cle: z
          .string()
          .trim()
          .regex(/^[a-z0-9]{8,40}$/i),
      })
      .partial()
      .safeParse(request.body);
    if (!corps.success) {
      return reply.code(400).send({ error: "Cette clé d'application Dropbox n'est pas valide." });
    }
    await lireReglages();
    if (corps.data.cle) await modifierReglages({ dropboxAppKey: corps.data.cle });
    const cle = cleDropbox(await lireReglages());
    if (!cle) return reply.code(400).send({ error: "Saisissez la clé d'application Dropbox." });
    const { url, verificateur } = preparerConnexion(cle);
    connexions.set(request.auth!.sub, {
      cle,
      verificateur,
      jusqua: Date.now() + DUREE_PREPARATION,
    });
    return { url };
  });

  app.post("/api/admin/system/backup/dropbox/finish", sudo, async (request, reply) => {
    const corps = z.object({ code: z.string().trim().min(8).max(500) }).safeParse(request.body);
    const connexion = connexions.get(request.auth!.sub);
    if (!corps.success || !connexion || connexion.jusqua < Date.now()) {
      return reply
        .code(400)
        .send({ error: "Recommencez : cliquez sur « Connecter Dropbox », puis collez le code." });
    }
    try {
      const { acces, durable } = await echangerCode(
        connexion.cle,
        corps.data.code,
        connexion.verificateur
      );
      const compte = await nomDuCompte(acces);
      const existantes = (await listerSauvegardes(acces)).length;
      // Serveur neuf qui retrouve des sauvegardes : rien n'est envoyé avant la restauration.
      const enPause = existantes > 0 && (await prisma.user.count()) === 0;
      await lireReglages();
      await modifierReglages({
        dropboxRefreshTokenEncrypted: encryptSecret(durable),
        dropboxAccount: compte,
        autoEnabled: !enPause,
        lastError: null,
      });
      connexions.delete(request.auth!.sub);
      const code = await codeDeRecuperation();
      await journal(request, "BACKUP_DROPBOX_CONNECT", { compte });
      if (!enPause)
        sauvegarderMaintenant().catch((err) => request.log.error({ err }, "sauvegarde"));
      return { ok: true, compte, code, enPause, existantes };
    } catch (erreur) {
      return refuser(reply, erreur);
    }
  });

  app.delete("/api/admin/system/backup/dropbox", sudo, async (request) => {
    await lireReglages();
    await modifierReglages({
      dropboxRefreshTokenEncrypted: null,
      dropboxAccount: null,
      autoEnabled: false,
      lastError: null,
    });
    await journal(request, "BACKUP_DROPBOX_DISCONNECT");
    return { ok: true };
  });

  app.get("/api/admin/system/backup/files", async (_request, reply) => {
    try {
      const acces = await accesDropbox();
      return { fichiers: acces ? await listerSauvegardes(acces) : [] };
    } catch (erreur) {
      return refuser(reply, erreur);
    }
  });

  app.post("/api/admin/system/backup/run", sudo, async (request, reply) => {
    try {
      const resultat = await sauvegarderMaintenant();
      // Sauvegarder soi-même relance aussi l'automatique mis en pause.
      await modifierReglages({ autoEnabled: true });
      await journal(request, "BACKUP_RUN", resultat);
      return resultat;
    } catch (erreur) {
      return refuser(reply, erreur);
    }
  });

  /* ──────────────────────── CODE ET FICHIER ──────────────────────── */

  app.post("/api/admin/system/backup/code", sudo, async (request) => {
    const code = await codeDeRecuperation();
    await journal(request, "BACKUP_CODE_SHOWN");
    return { code };
  });

  app.post("/api/admin/system/backup/download", sudo, async (request, reply) => {
    const code = await codeDeRecuperation();
    const dossier = await dossierTemporaire();
    const nom = nomDeSauvegarde();
    const fichier = path.join(dossier, nom);
    await creerSauvegarde(code, origine(), fichier);
    await journal(request, "BACKUP_DOWNLOAD", { nom });
    const flux = createReadStream(fichier);
    flux.on("close", () => void fs.rm(dossier, { recursive: true, force: true }));
    return reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Disposition", `attachment; filename="${nom}"`)
      .header("Cache-Control", "no-store")
      .send(flux);
  });

  /* ────────────────────────── RESTAURATION ────────────────────────── */

  /** Première étape : ouvrir la sauvegarde et dire ce qu'elle contient, sans rien toucher. */
  app.post("/api/admin/system/backup/restore/prepare", sudo, async (request, reply) => {
    const dossier = await dossierTemporaire();
    const chiffre = path.join(dossier, "sauvegarde.obk");
    let garde = false;
    try {
      let code = "";
      if (request.isMultipart()) {
        const piece = await request.file({ limits: { fileSize: MAX_SAUVEGARDE, files: 1 } });
        if (!piece) return reply.code(400).send({ error: "Choisissez le fichier de sauvegarde." });
        await pipeline(piece.file, createWriteStream(chiffre, { mode: 0o600 }));
        if (piece.file.truncated) {
          return reply.code(413).send({ error: "Fichier trop volumineux (2 Go au maximum)." });
        }
        // Le code est envoyé AVANT le fichier : multipart ne lit que ce qui précède.
        code = String((piece.fields.code as { value?: unknown } | undefined)?.value ?? "");
      } else {
        const corps = z
          .object({ code: z.string().max(100), nom: NOM_DE_FICHIER })
          .safeParse(request.body);
        if (!corps.success) return reply.code(400).send({ error: "Choisissez une sauvegarde." });
        const acces = await accesDropbox();
        if (!acces) return reply.code(400).send({ error: "Connectez d'abord Dropbox." });
        await telechargerFichier(acces, corps.data.nom, chiffre);
        code = corps.data.code;
      }
      const clair = path.join(dossier, "sauvegarde.clair");
      const manifeste = await dechiffrerSauvegarde(chiffre, code, clair);
      await verifierVersion(manifeste);
      const id = crypto.randomUUID();
      preparations.set(id, { admin: request.auth!.sub, code, dossier, manifeste });
      setTimeout(() => void oublierPreparation(id), DUREE_PREPARATION).unref();
      garde = true;
      return {
        id,
        creeLe: manifeste.creeLe,
        origine: manifeste.origine,
        contenu: manifeste.contenu,
        clientsIci: await prisma.user.count(),
      };
    } catch (erreur) {
      return refuser(reply, erreur);
    } finally {
      if (!garde) await fs.rm(dossier, { recursive: true, force: true });
    }
  });

  app.post("/api/admin/system/backup/restore/apply", sudo, async (request, reply) => {
    const corps = z
      .object({ id: z.string().uuid(), remplacer: z.boolean().default(false) })
      .safeParse(request.body);
    const preparation = corps.success ? preparations.get(corps.data.id) : undefined;
    if (!corps.success || !preparation || preparation.admin !== request.auth!.sub) {
      return reply
        .code(400)
        .send({ error: "Vérifiez à nouveau la sauvegarde avant de restaurer." });
    }
    const clients = await prisma.user.count();
    if (clients > 0 && !corps.data.remplacer) {
      return reply.code(409).send({
        error: `Cochez la case : les ${clients} client(s) présents ici seront remplacés.`,
      });
    }
    const auteur = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { email: true },
    });
    try {
      // Filet de sécurité : ce qui va être remplacé est d'abord mis de côté sur ce serveur.
      if (clients > 0) {
        const secours = path.join(PRIVATE_DIR, DOSSIER_SECOURS);
        await fs.mkdir(secours, { recursive: true });
        await creerSauvegarde(preparation.code, origine(), path.join(secours, nomDeSauvegarde()));
      }
      await restaurerSauvegarde(path.join(preparation.dossier, "sauvegarde.clair"));
    } catch (erreur) {
      return refuser(reply, erreur);
    } finally {
      await oublierPreparation(corps.data.id);
    }
    oublierBanques();
    const administrateurs = await prisma.adminUser.findMany({
      where: { role: "SUPERADMIN", suspendedAt: null },
      select: { email: true },
    });
    // L'administrateur qui a lancé la restauration n'est plus dans la base : le
    // journal le nomme au lieu de le référencer. La restauration est faite, un
    // journal en échec ne doit pas la faire passer pour ratée.
    await prisma.auditLog
      .create({
        data: {
          actorType: "SYSTEM",
          action: "BACKUP_RESTORE",
          entityType: "Backup",
          entityId: "installation",
          meta: {
            par: auteur?.email ?? null,
            creeLe: preparation.manifeste.creeLe,
            origine: preparation.manifeste.origine,
          },
        },
      })
      .catch((err) => request.log.error({ err }, "journal de restauration"));
    // Les comptes administrateurs sont désormais ceux de la sauvegarde.
    clearAuthCookies(reply);
    return { ok: true, administrateurs: administrateurs.map((a) => a.email) };
  });
}
