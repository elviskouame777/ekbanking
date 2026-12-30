import path from "node:path";
import fs from "node:fs/promises";
import type { FastifyBaseLogger } from "fastify";
import { prisma } from "./prisma.js";
import { env } from "./env.js";
import { encryptSecret, decryptSecret } from "./crypto.js";
import { creerSauvegarde, dossierTemporaire, nouveauCode } from "./sauvegarde.js";
import { envoyerFichier, jetonAcces, listerSauvegardes, supprimerFichier } from "./dropbox.js";

/** Sauvegardes gardées dans Dropbox pour chaque adresse de serveur. */
const GARDEES = 30;
const HEURE = 3_600_000;

export const lireReglages = () =>
  prisma.backupSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

type Reglages = Awaited<ReturnType<typeof lireReglages>>;

export const modifierReglages = (data: Partial<Omit<Reglages, "id">>) =>
  prisma.backupSetting.update({ where: { id: 1 }, data });

/** Clé publique de l'application Dropbox : celle du serveur, sinon celle saisie à l'écran. */
export const cleDropbox = (r: Reglages) =>
  (process.env.DROPBOX_APP_KEY ?? "").trim() || r.dropboxAppKey || "";

export async function codeDeRecuperation(): Promise<string> {
  const connu = decryptSecret((await lireReglages()).recoveryCodeEncrypted);
  if (connu) return connu;
  const code = nouveauCode();
  await modifierReglages({ recoveryCodeEncrypted: encryptSecret(code) });
  return code;
}

export async function accesDropbox(): Promise<string | null> {
  const r = await lireReglages();
  const durable = decryptSecret(r.dropboxRefreshTokenEncrypted);
  const cle = cleDropbox(r);
  return durable && cle ? jetonAcces(cle, durable) : null;
}

export const origine = () => {
  try {
    return new URL(env.publicBaseUrl).hostname;
  } catch {
    return "serveur";
  }
};

export function nomDeSauvegarde(date = new Date()): string {
  const jour = date.toISOString().slice(0, 19).replace("T", "-").replace(/:/g, "");
  return `openbanking-${origine()}-${jour}.obk`;
}

/** Seules les sauvegardes de cette adresse sont purgées : celles d'un autre serveur restent. */
export function aPurger(noms: string[], adresse: string): string[] {
  const prefixe = `openbanking-${adresse}-`;
  const les = noms.filter(
    (n) => n.startsWith(prefixe) && /^\d{4}-\d{2}-\d{2}-\d{6}\.obk$/.test(n.slice(prefixe.length))
  );
  return les.sort().reverse().slice(GARDEES);
}

let enCours: Promise<{ nom: string; taille: number }> | null = null;

async function sauvegarder() {
  await lireReglages();
  await modifierReglages({ lastAttemptAt: new Date() });
  const dossier = await dossierTemporaire();
  try {
    const acces = await accesDropbox();
    if (!acces) throw new Error("Aucun compte Dropbox connecté.");
    const nom = nomDeSauvegarde();
    const fichier = path.join(dossier, nom);
    await creerSauvegarde(await codeDeRecuperation(), origine(), fichier);
    const { size } = await fs.stat(fichier);
    await envoyerFichier(acces, nom, fichier);
    await modifierReglages({
      lastSuccessAt: new Date(),
      lastFileName: nom,
      lastSizeBytes: size,
      lastError: null,
    });
    // La sauvegarde est faite : un échec du ménage ne la remet pas en cause.
    try {
      const distantes = await listerSauvegardes(acces);
      for (const ancienne of aPurger(
        distantes.map((f) => f.nom),
        origine()
      )) {
        await supprimerFichier(acces, ancienne);
      }
    } catch {
      /* Les anciennes seront retirées à la prochaine. */
    }
    return { nom, taille: size };
  } catch (erreur) {
    await modifierReglages({ lastError: (erreur as Error).message.slice(0, 300) });
    throw erreur;
  } finally {
    await fs.rm(dossier, { recursive: true, force: true });
  }
}

/** Une seule sauvegarde à la fois : un second appel attend la première. */
export function sauvegarderMaintenant() {
  enCours ??= sauvegarder().finally(() => {
    enCours = null;
  });
  return enCours;
}

export function sauvegardeDue(r: Reglages, maintenant = Date.now()): boolean {
  if (!r.autoEnabled || !r.dropboxRefreshTokenEncrypted) return false;
  // Après un échec, on réessaie une heure plus tard, pas à chaque tour.
  if (r.lastError && r.lastAttemptAt && maintenant - r.lastAttemptAt.getTime() < HEURE) {
    return false;
  }
  return !r.lastSuccessAt || maintenant - r.lastSuccessAt.getTime() >= r.intervalHours * HEURE;
}

/** Ce qui doit alerter le super administrateur, ou null si tout va bien. */
export function alerteSauvegarde(r: Reglages, maintenant = Date.now()) {
  if (!r.dropboxRefreshTokenEncrypted) return "non-configuree";
  if (!r.autoEnabled) return "en-pause";
  if (r.lastError) return "echec";
  const retard = 2 * r.intervalHours * HEURE;
  if (r.lastSuccessAt && maintenant - r.lastSuccessAt.getTime() > retard) return "en-retard";
  return null;
}

export function demarrerSchedulerSauvegarde(log: FastifyBaseLogger): () => void {
  const tick = async () => {
    try {
      if (sauvegardeDue(await lireReglages())) {
        const { nom, taille } = await sauvegarderMaintenant();
        log.info({ nom, taille }, "sauvegarde envoyée");
      }
    } catch (err) {
      log.error({ err }, "sauvegarde automatique en échec");
    }
  };
  const premier = setTimeout(tick, 60_000);
  const periodique = setInterval(tick, 5 * 60_000);
  premier.unref();
  periodique.unref();
  return () => {
    clearTimeout(premier);
    clearInterval(periodique);
  };
}
