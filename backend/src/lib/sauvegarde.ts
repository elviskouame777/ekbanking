import crypto from "node:crypto";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { encryptSecret, decryptSecret } from "./crypto.js";
import { chiffrerPiece, dechiffrerPiece } from "./privateFiles.js";
import { UPLOADS_DIR, PRIVATE_DIR } from "./storage.js";

/**
 * SAUVEGARDE COMPLÈTE D'UNE INSTALLATION.
 *
 * Un seul fichier contient toute la base (banques, clients, comptes, réglages,
 * thèmes, administrateurs, domaines…) et tous les fichiers téléversés. Restauré
 * sur un serveur neuf, il remet l'installation dans l'état où elle était.
 *
 * Les tables sont lues dans le catalogue de la base, pas dans une liste écrite
 * ici : une table ajoutée plus tard est sauvegardée sans rien changer.
 *
 * LES SECRETS. Numéros de carte, secrets 2FA, mots de passe SMTP et pièces sont
 * chiffrés avec des clés propres à chaque installation : ils sont déchiffrés à la
 * sauvegarde puis rechiffrés avec les clés du serveur qui restaure. Le fichier
 * les contient donc en clair à l'intérieur, d'où son chiffrement par le code de
 * récupération (AES-256-GCM).
 *
 * Format : « OBK1 » | sel (16) | iv (12) | gzip d'enregistrements, chiffré | sceau (16).
 * Enregistrement : longueur d'en-tête, longueur de corps, en-tête JSON, corps.
 */

const MARQUE = Buffer.from("OBK1", "ascii");
const TAILLE_SEL = 16;
const TAILLE_IV = 12;
const TAILLE_SCEAU = 16;
const TAILLE_DEBUT = MARQUE.length + TAILLE_SEL + TAILLE_IV;
const LIGNES_PAR_BLOC = 500;
/** Copies faites avant une restauration : elles ne repartent pas dans les sauvegardes. */
export const DOSSIER_SECOURS = "avant-restauration";

export class SauvegardeError extends Error {}

/* ─────────────────────── LE CODE DE RÉCUPÉRATION ─────────────────────── */

/** 32 signes sans 0, 1, I ni O, qui se confondent quand on les recopie. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function nouveauCode(): string {
  const signes = Array.from(crypto.randomBytes(20), (o) => ALPHABET[o & 31]).join("");
  return signes.match(/.{4}/g)!.join("-");
}

export const normaliserCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

const cleDe = (code: string, sel: Buffer) => crypto.scryptSync(normaliserCode(code), sel, 32);

/* ─────────────────────── LECTURE DU CATALOGUE ─────────────────────── */

type Db = Prisma.TransactionClient;
interface Colonne {
  nom: string;
  type: string;
}

const q = (nom: string) => `"${nom.replace(/"/g, '""')}"`;

async function lireTables(db: Db): Promise<string[]> {
  const lignes = await db.$queryRawUnsafe<{ nom: string }[]>(
    `SELECT tablename::text AS nom FROM pg_tables
      WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'
      ORDER BY tablename`
  );
  return lignes.map((l) => l.nom);
}

async function lireColonnes(db: Db): Promise<Map<string, Colonne[]>> {
  const lignes = await db.$queryRawUnsafe<{ t: string; nom: string; type: string }[]>(
    `SELECT table_name::text AS t, column_name::text AS nom, data_type::text AS type
       FROM information_schema.columns
      WHERE table_schema = current_schema()
      ORDER BY table_name, ordinal_position`
  );
  const colonnes = new Map<string, Colonne[]>();
  for (const { t, nom, type } of lignes) {
    if (!colonnes.has(t)) colonnes.set(t, []);
    colonnes.get(t)!.push({ nom, type });
  }
  return colonnes;
}

async function lireMigrations(db: Db): Promise<string[]> {
  const lignes = await db.$queryRawUnsafe<{ nom: string }[]>(
    `SELECT migration_name::text AS nom FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      ORDER BY migration_name`
  );
  return lignes.map((l) => l.nom);
}

/* ─────────────────────────── LES SECRETS ─────────────────────────── */

const FORME_CHIFFREE = /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/;

/** Déchiffre les colonnes secrètes d'une ligne et note lesquelles dans « $chiffres ». */
function sortirSecrets(ligne: string): string {
  if (!ligne.includes('"v1.')) return ligne;
  const objet = JSON.parse(ligne) as Record<string, unknown>;
  const chiffres: string[] = [];
  for (const [colonne, valeur] of Object.entries(objet)) {
    if (typeof valeur !== "string" || !FORME_CHIFFREE.test(valeur)) continue;
    // Illisible avec la clé d'ici : la valeur voyage telle quelle.
    const clair = decryptSecret(valeur);
    if (clair === null) continue;
    objet[colonne] = clair;
    chiffres.push(colonne);
  }
  if (chiffres.length) objet.$chiffres = chiffres;
  return JSON.stringify(objet);
}

function rentrerSecrets(ligne: Record<string, unknown>): Record<string, unknown> {
  const { $chiffres, ...objet } = ligne as { $chiffres?: string[] } & Record<string, unknown>;
  for (const colonne of $chiffres ?? []) objet[colonne] = encryptSecret(String(objet[colonne]));
  return objet;
}

/* ─────────────────────────── LES FICHIERS ─────────────────────────── */

const ZONES = { uploads: UPLOADS_DIR, private: PRIVATE_DIR } as const;
type Zone = keyof typeof ZONES;

async function listerFichiers(): Promise<{ zone: Zone; nom: string }[]> {
  const liste: { zone: Zone; nom: string }[] = [];
  for (const zone of Object.keys(ZONES) as Zone[]) {
    const racine = ZONES[zone];
    let entrees;
    try {
      entrees = await fs.readdir(racine, { recursive: true, withFileTypes: true });
    } catch (erreur) {
      if ((erreur as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw erreur;
    }
    for (const e of entrees) {
      const nom = path.relative(racine, path.join(e.parentPath, e.name));
      if (e.isFile() && !nom.startsWith(DOSSIER_SECOURS + path.sep)) liste.push({ zone, nom });
    }
  }
  return liste;
}

/** Chemin d'un fichier restauré : il ne doit jamais sortir de sa zone. */
export function cheminDeZone(zone: string, nom: string): string {
  const racine = ZONES[zone as Zone];
  if (!racine) throw new SauvegardeError("Ce fichier de sauvegarde est abîmé.");
  const chemin = path.resolve(racine, nom);
  if (!chemin.startsWith(path.resolve(racine) + path.sep)) {
    throw new SauvegardeError("Ce fichier de sauvegarde est abîmé.");
  }
  return chemin;
}

/* ──────────────────────────── L'ÉCRITURE ──────────────────────────── */

export interface Manifeste {
  format: "openbanking-complet";
  version: 1;
  creeLe: string;
  origine: string;
  migrations: string[];
  contenu: {
    banques: number;
    clients: number;
    comptes: number;
    virements: number;
    cartes: number;
    fichiers: number;
  };
}

function enregistrement(enTete: object, corps: Buffer = Buffer.alloc(0)): Buffer {
  const tete = Buffer.from(JSON.stringify(enTete), "utf8");
  const longueurs = Buffer.alloc(8);
  longueurs.writeUInt32BE(tete.length, 0);
  longueurs.writeUInt32BE(corps.length, 4);
  return Buffer.concat([longueurs, tete, corps]);
}

/** Écrit la sauvegarde de toute l'installation dans `destination`. */
export async function creerSauvegarde(
  code: string,
  origine: string,
  destination: string
): Promise<Manifeste> {
  // Un seul instantané : un virement exécuté pendant la lecture ne laisse pas la moitié de lui-même.
  const { migrations, tables } = await prisma.$transaction(
    async (tx) => {
      const colonnes = await lireColonnes(tx);
      const tables = new Map<string, string[]>();
      for (const table of await lireTables(tx)) {
        // Tout en texte : un montant relu comme nombre JavaScript perdrait des centimes.
        const champs = colonnes
          .get(table)!
          .map((c) => (c.type.startsWith("json") ? q(c.nom) : `${q(c.nom)}::text AS ${q(c.nom)}`))
          .join(", ");
        const lignes = await tx.$queryRawUnsafe<{ l: string }[]>(
          `SELECT row_to_json(r)::text AS l FROM (SELECT ${champs} FROM ${q(table)}) r`
        );
        tables.set(
          table,
          lignes.map((x) => sortirSecrets(x.l))
        );
      }
      return { migrations: await lireMigrations(tx), tables };
    },
    { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 300_000 }
  );

  const fichiers = await listerFichiers();
  const compte = (table: string) => tables.get(table)?.length ?? 0;
  const manifeste: Manifeste = {
    format: "openbanking-complet",
    version: 1,
    creeLe: new Date().toISOString(),
    origine,
    migrations,
    contenu: {
      banques: compte("Bank"),
      clients: compte("User"),
      comptes: compte("Account"),
      virements: compte("Transfer"),
      cartes: compte("Card"),
      fichiers: fichiers.length,
    },
  };

  async function* enregistrements() {
    yield enregistrement({ t: "manifeste" }, Buffer.from(JSON.stringify(manifeste)));
    for (const [nom, lignes] of tables) {
      for (let i = 0; i < lignes.length || i === 0; i += LIGNES_PAR_BLOC) {
        const bloc = `[${lignes.slice(i, i + LIGNES_PAR_BLOC).join(",")}]`;
        yield enregistrement({ t: "table", nom }, Buffer.from(bloc, "utf8"));
      }
    }
    for (const { zone, nom } of fichiers) {
      let contenu: Buffer;
      try {
        contenu = await fs.readFile(cheminDeZone(zone, nom));
      } catch (erreur) {
        // Supprimé entre la liste et la lecture.
        if ((erreur as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw erreur;
      }
      let clair = false;
      if (zone === "private") {
        try {
          contenu = dechiffrerPiece(contenu);
          clair = true;
        } catch {
          /* Illisible avec la clé d'ici : la pièce voyage telle quelle. */
        }
      }
      yield enregistrement({ t: "fichier", zone, nom, clair }, contenu);
    }
  }

  const sel = crypto.randomBytes(TAILLE_SEL);
  const iv = crypto.randomBytes(TAILLE_IV);
  const chiffreur = crypto.createCipheriv("aes-256-gcm", cleDe(code, sel), iv);
  await fs.writeFile(destination, Buffer.concat([MARQUE, sel, iv]), { mode: 0o600 });
  await pipeline(
    Readable.from(enregistrements(), { objectMode: false }),
    zlib.createGzip(),
    chiffreur,
    createWriteStream(destination, { flags: "a" })
  );
  await fs.appendFile(destination, chiffreur.getAuthTag());
  return manifeste;
}

/* ───────────────────────────── LA LECTURE ───────────────────────────── */

/** Déchiffre une sauvegarde vers `destination`. Le sceau est vérifié avant tout usage. */
export async function dechiffrerSauvegarde(
  source: string,
  code: string,
  destination: string
): Promise<Manifeste> {
  const { size } = await fs.stat(source);
  const debut = Buffer.alloc(TAILLE_DEBUT);
  const sceau = Buffer.alloc(TAILLE_SCEAU);
  if (size > TAILLE_DEBUT + TAILLE_SCEAU) {
    const fichier = await fs.open(source, "r");
    try {
      await fichier.read(debut, 0, TAILLE_DEBUT, 0);
      await fichier.read(sceau, 0, TAILLE_SCEAU, size - TAILLE_SCEAU);
    } finally {
      await fichier.close();
    }
  }
  if (!debut.subarray(0, MARQUE.length).equals(MARQUE)) {
    throw new SauvegardeError("Ce fichier n'est pas une sauvegarde OpenBanking.");
  }
  const sel = debut.subarray(MARQUE.length, MARQUE.length + TAILLE_SEL);
  const iv = debut.subarray(MARQUE.length + TAILLE_SEL);
  const dechiffreur = crypto.createDecipheriv("aes-256-gcm", cleDe(code, sel), iv);
  dechiffreur.setAuthTag(sceau);
  try {
    await pipeline(
      createReadStream(source, { start: TAILLE_DEBUT, end: size - TAILLE_SCEAU - 1 }),
      dechiffreur,
      zlib.createGunzip(),
      createWriteStream(destination, { mode: 0o600 })
    );
  } catch {
    throw new SauvegardeError("Code de récupération incorrect, ou fichier abîmé.");
  }
  for await (const { enTete, corps } of lireEnregistrements(destination)) {
    const manifeste = enTete.t === "manifeste" ? (JSON.parse(corps.toString()) as Manifeste) : null;
    if (manifeste?.format === "openbanking-complet" && manifeste.version === 1) return manifeste;
    break;
  }
  throw new SauvegardeError("Cette sauvegarde vient d'une version que ce serveur ne lit pas.");
}

async function* lireEnregistrements(chemin: string) {
  const fichier = await fs.open(chemin, "r");
  try {
    const { size } = await fichier.stat();
    let position = 0;
    const prendre = async (longueur: number) => {
      if (position + longueur > size) throw new SauvegardeError("Sauvegarde incomplète.");
      const bloc = Buffer.alloc(longueur);
      if (longueur) await fichier.read(bloc, 0, longueur, position);
      position += longueur;
      return bloc;
    };
    while (position < size) {
      const longueurs = await prendre(8);
      const enTete = JSON.parse((await prendre(longueurs.readUInt32BE(0))).toString("utf8")) as {
        t: string;
        nom?: string;
        zone?: string;
        clair?: boolean;
      };
      yield { enTete, corps: await prendre(longueurs.readUInt32BE(4)) };
    }
  } finally {
    await fichier.close();
  }
}

/* ────────────────────────── LA RESTAURATION ────────────────────────── */

/** Une sauvegarde plus récente que ce serveur contient des colonnes qu'il ne connaît pas. */
export async function verifierVersion(manifeste: Manifeste): Promise<void> {
  const ici = new Set(await lireMigrations(prisma));
  if (manifeste.migrations.some((m) => !ici.has(m))) {
    throw new SauvegardeError(
      "Cette sauvegarde vient d'une version plus récente d'OpenBanking. " +
        "Mettez d'abord ce serveur à jour."
    );
  }
}

/**
 * Remplace le contenu de l'installation par celui d'une sauvegarde déchiffrée.
 * La base change d'un bloc : au moindre refus, elle reste comme avant.
 */
export async function restaurerSauvegarde(clair: string): Promise<void> {
  // Les fichiers d'abord : en trop, ils ne gênent pas ; manquants, la base mentirait.
  for await (const { enTete, corps } of lireEnregistrements(clair)) {
    if (enTete.t !== "fichier") continue;
    const chemin = cheminDeZone(enTete.zone!, enTete.nom!);
    await fs.mkdir(path.dirname(chemin), { recursive: true });
    await fs.writeFile(
      chemin,
      enTete.zone === "private" && enTete.clair ? chiffrerPiece(corps) : corps
    );
  }

  await prisma.$transaction(
    async (tx) => {
      const colonnes = await lireColonnes(tx);
      const presentes = new Set(await lireTables(tx));

      // Les liens entre tables sont retirés le temps du chargement, puis reposés :
      // les reposer vérifie toutes les lignes d'un coup.
      const liens = await tx.$queryRawUnsafe<{ nom: string; t: string; definition: string }[]>(
        `SELECT c.conname::text AS nom, r.relname::text AS t, pg_get_constraintdef(c.oid) AS definition
           FROM pg_constraint c
           JOIN pg_class r ON r.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = r.relnamespace
          WHERE c.contype = 'f' AND n.nspname = current_schema()`
      );
      for (const lien of liens) {
        await tx.$executeRawUnsafe(`ALTER TABLE ${q(lien.t)} DROP CONSTRAINT ${q(lien.nom)}`);
      }

      const videes = new Set<string>();
      for await (const { enTete, corps } of lireEnregistrements(clair)) {
        const table = enTete.nom!;
        if (enTete.t !== "table" || !presentes.has(table)) continue;
        if (!videes.has(table)) {
          await tx.$executeRawUnsafe(`TRUNCATE TABLE ${q(table)}`);
          videes.add(table);
        }
        const lignes = (JSON.parse(corps.toString("utf8")) as Record<string, unknown>[]).map(
          rentrerSecrets
        );
        if (!lignes.length) continue;
        // Une colonne ajoutée depuis la sauvegarde garde sa valeur par défaut.
        const champs = colonnes
          .get(table)!
          .filter((c) => c.nom in lignes[0]!)
          .map((c) => q(c.nom))
          .join(", ");
        await tx.$executeRawUnsafe(
          `INSERT INTO ${q(table)} (${champs})
           SELECT ${champs} FROM json_populate_recordset(NULL::${q(table)}, $1::json)`,
          JSON.stringify(lignes)
        );
      }

      for (const lien of liens) {
        await tx.$executeRawUnsafe(
          `ALTER TABLE ${q(lien.t)} ADD CONSTRAINT ${q(lien.nom)} ${lien.definition}`
        );
      }
    },
    { maxWait: 10_000, timeout: 600_000 }
  );
}

/** Dossier de travail jetable, lisible par le seul serveur. */
export const dossierTemporaire = () => fs.mkdtemp(path.join(os.tmpdir(), "openbanking-"));
