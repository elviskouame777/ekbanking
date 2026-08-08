import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { PRIVATE_DIR } from "./storage.js";
import { env } from "./env.js";

/**
 * Stockage des pièces personnelles : justificatifs de virement ET pièces du
 * dossier client (carte d'identité, justificatif de domicile, avis d'imposition).
 *
 * ⚠️ Ces fichiers NE DOIVENT PAS atterrir dans `uploads/`, qui est servi
 * publiquement : n'importe qui devinant une URL pourrait les lire. Ils vivent
 * donc dans un dossier privé, jamais monté en statique, et ne sont accessibles
 * que par une route qui vérifie l'identité du demandeur.
 *
 * TROIS RÈGLES GOUVERNENT CE FICHIER :
 *
 *  1. LE TYPE EST DÉDUIT DES OCTETS, JAMAIS DÉCLARÉ. Le `Content-Type` d'une
 *     partie multipart et l'extension du nom de fichier sont deux chaînes que
 *     l'émetteur choisit librement et indépendamment l'une de l'autre : les
 *     croire, c'est accepter un exécutable annoncé « image/png ». On lit les
 *     premiers octets et on ne garde que ce qu'on reconnaît.
 *  2. LE NOM DU CLIENT NE SERT JAMAIS DE NOM DE FICHIER. Ni sur le disque
 *     (nom aléatoire), ni dans le `Content-Disposition` renvoyé au conseiller
 *     (composé par nomDeTelechargement, à partir de l'extension RÉELLE).
 *  3. LE CONTENU EST CHIFFRÉ AU REPOS. Une sauvegarde de volume, un accès au
 *     disque persistant ou un dump du dossier ne doivent pas rendre une carte
 *     d'identité lisible. Une pièce d'identité ne se change pas comme un mot de
 *     passe : la fuite serait définitive.
 */

export { PRIVATE_DIR };

export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024; // 5 Mo, comme spécifié

export class PrivateFileError extends Error {}

/* ═════════════════════════════════════════════════════════════════════════
   1. FORMATS ACCEPTÉS — RECONNUS AUX OCTETS

   La signature (« magic number ») est le SEUL juge. L'ancien code lisait le
   type MIME annoncé par le client dans la partie multipart : un exécutable
   Windows envoyé sous l'étiquette « image/png » était accepté sans un regard
   sur son contenu, puis rendu au conseiller sous le nom et l'extension que le
   déposant avait choisis.

   ⚠️ Ajouter un format ici, c'est ajouter une signature. Une entrée sans
   signature vérifiable rouvrirait exactement le trou qu'on vient de fermer.
   ═════════════════════════════════════════════════════════════════════════ */

interface FormatAccepte {
  /** Type MIME CANONIQUE, écrit en base et renvoyé en Content-Type. */
  mimeType: string;
  /** Extension réelle, la seule qui sera jamais posée sur un nom de fichier. */
  extension: ".pdf" | ".jpg" | ".png";
  libelle: string;
  /** Octets d'en-tête attendus, à l'offset 0. Au moins un. */
  signatures: Buffer[];
}

const FORMATS: FormatAccepte[] = [
  {
    mimeType: "application/pdf",
    extension: ".pdf",
    libelle: "PDF",
    // « %PDF »
    signatures: [Buffer.from("25504446", "hex")],
  },
  {
    mimeType: "image/jpeg",
    extension: ".jpg",
    libelle: "JPEG",
    // SOI + marqueur : commun à JFIF, Exif et aux variantes brutes.
    signatures: [Buffer.from("ffd8ff", "hex")],
  },
  {
    mimeType: "image/png",
    extension: ".png",
    libelle: "PNG",
    signatures: [Buffer.from("89504e470d0a1a0a", "hex")],
  },
];

const FORMATS_LISIBLES = FORMATS.map((f) => f.libelle).join(", ");

/** Format reconnu aux premiers octets, ou null. Ne lit AUCUNE métadonnée. */
function reconnaitreFormat(buffer: Buffer): FormatAccepte | null {
  for (const format of FORMATS) {
    for (const signature of format.signatures) {
      if (buffer.length >= signature.length && buffer.subarray(0, signature.length).equals(signature)) {
        return format;
      }
    }
  }
  return null;
}

/** Format d'un type MIME déjà enregistré en base (donc déjà validé au dépôt). */
function formatDuMime(mimeType: string | null | undefined): FormatAccepte | null {
  if (!mimeType) return null;
  return FORMATS.find((f) => f.mimeType === mimeType) ?? null;
}

/**
 * Nom de fichier RENDU AU DEMANDEUR — composé par le serveur, jamais par le
 * déposant.
 *
 * C'est la seconde moitié du correctif : vérifier les octets empêche de
 * stocker un exécutable, mais tant que le nom rendu vient du client, le
 * fichier arrive dans le dossier « Téléchargements » du conseiller sous
 * l'extension que le client a voulue — et les en-têtes `attachment`,
 * `nosniff` et `sandbox` n'y peuvent rien : ils gouvernent une navigation,
 * pas un fetch() suivi d'un a.download.
 *
 * @param libelle  ce que la pièce EST (« Carte nationale d'identité »)
 * @param mimeType type canonique enregistré au dépôt
 */
export function nomDeTelechargement(libelle: string, mimeType: string | null | undefined): string {
  const base =
    String(libelle || "piece")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "") // accents décomposés par NFD
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 60) || "piece";
  // Extension inconnue (ligne héritée d'avant la vérification des signatures) :
  // « .bin » est inerte partout et n'invite aucun double-clic.
  const ext = formatDuMime(mimeType)?.extension ?? ".bin";
  return `${base}${ext}`;
}

/* ═════════════════════════════════════════════════════════════════════════
   2. CHIFFREMENT AU REPOS

   Même construction que lib/crypto.ts (AES-256-GCM : confidentialité ET
   authenticité), mais avec une CLÉ DISTINCTE : compromettre les numéros de
   carte ne doit pas ouvrir les pièces d'identité, et réciproquement.

   Le cadre n'est PAS le format texte « v1.<iv>.<tag>.<chiffré> » de crypto.ts :
   celui-ci encode en base64url, ce qui gonflerait de 33 % un fichier de 5 Mo
   pour rien. On écrit du binaire :

       "EKB1" (4 o) | iv (12 o) | tag GCM (16 o) | chiffré

   LES FICHIERS DÉJÀ DÉPOSÉS RESTENT LISIBLES : la lecture reconnaît le cadre
   à son marqueur et, à défaut, rend le fichier tel quel — c'est un fichier
   d'avant le chiffrement. Ils seront chiffrés au premier remplacement par le
   titulaire. Sans cette tolérance, la mise en service rendrait d'un coup
   illisible tout dossier client déjà constitué.
   ═════════════════════════════════════════════════════════════════════════ */

const CADRE = Buffer.from("EKB1", "ascii");
const IV_BYTES = 12; // taille recommandée pour GCM
const TAG_BYTES = 16;
const ALGO = "aes-256-gcm";

let clefEnCache: Buffer | null = null;

function clef(): Buffer {
  if (clefEnCache) return clefEnCache;
  const brut = env.documentEncryptionKey;
  // 32 octets attendus. Hexadécimal (64 caractères) accepté tel quel ; toute
  // autre valeur est dérivée par SHA-256 — même règle que lib/crypto.ts.
  clefEnCache = /^[0-9a-fA-F]{64}$/.test(brut)
    ? Buffer.from(brut, "hex")
    : crypto.createHash("sha256").update(brut, "utf8").digest();
  return clefEnCache;
}

function chiffrer(clair: Buffer): Buffer {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, clef(), iv);
  const enc = Buffer.concat([cipher.update(clair), cipher.final()]);
  return Buffer.concat([CADRE, iv, cipher.getAuthTag(), enc]);
}

/** Déchiffre, ou rend le fichier tel quel s'il date d'avant le chiffrement. */
function dechiffrer(surDisque: Buffer): Buffer {
  const enTete = CADRE.length + IV_BYTES + TAG_BYTES;
  if (surDisque.length < enTete || !surDisque.subarray(0, CADRE.length).equals(CADRE)) {
    return surDisque; // fichier hérité, écrit en clair avant ce correctif
  }
  const iv = surDisque.subarray(CADRE.length, CADRE.length + IV_BYTES);
  const tag = surDisque.subarray(CADRE.length + IV_BYTES, enTete);
  const decipher = crypto.createDecipheriv(ALGO, clef(), iv);
  decipher.setAuthTag(tag);
  // Une altération du fichier fait échouer final() : on préfère l'échec net à
  // la remise d'octets douteux au conseiller.
  return Buffer.concat([decipher.update(surDisque.subarray(enTete)), decipher.final()]);
}

/* ═════════════════════════════════════════════════════════════════════════
   3. ÉCRITURE ET LECTURE
   ═════════════════════════════════════════════════════════════════════════ */

export async function ensurePrivateDir() {
  await fs.mkdir(PRIVATE_DIR, { recursive: true });
}

export interface PieceStockee {
  storedName: string;
  /** Taille du contenu EN CLAIR (ce que le titulaire a déposé). */
  sizeBytes: number;
  /** Type canonique DÉDUIT DES OCTETS — à écrire en base, jamais file.mimetype. */
  mimeType: string;
  extension: string;
}

/**
 * Écrit une pièce et renvoie son nom de stockage.
 *
 * Ne reçoit PLUS le type MIME déclaré par le client : il n'avait aucune valeur
 * probante et sa seule présence invitait à s'y fier. Le type renvoyé est celui
 * que les octets prouvent, et c'est LUI que l'appelant doit enregistrer.
 */
export async function storePrivateDocument(buffer: Buffer): Promise<PieceStockee> {
  if (buffer.length === 0) throw new PrivateFileError("Fichier vide.");
  if (buffer.length > MAX_DOCUMENT_BYTES) {
    throw new PrivateFileError(
      `Fichier trop volumineux (max ${MAX_DOCUMENT_BYTES / 1024 / 1024} Mo).`
    );
  }

  const format = reconnaitreFormat(buffer);
  if (!format) {
    throw new PrivateFileError(
      `Ce fichier n'est pas un document accepté. Formats autorisés : ${FORMATS_LISIBLES}. ` +
        "Le contrôle porte sur le CONTENU du fichier, pas sur son nom : renommer un fichier " +
        "en « .pdf » ne le transforme pas en PDF."
    );
  }

  await ensurePrivateDir();
  const storedName = `${crypto.randomBytes(16).toString("hex")}${format.extension}`;
  await fs.writeFile(path.join(PRIVATE_DIR, storedName), chiffrer(buffer));
  return {
    storedName,
    sizeBytes: buffer.length,
    mimeType: format.mimeType,
    extension: format.extension,
  };
}

/** Vérifie qu'un nom de stockage ne peut pas sortir du dossier privé. */
function assertSafeName(storedName: string) {
  if (!/^[a-f0-9]{32}\.(pdf|jpg|png)$/.test(storedName)) {
    throw new PrivateFileError("Référence de fichier invalide.");
  }
}

export async function readPrivateDocument(storedName: string): Promise<Buffer> {
  assertSafeName(storedName);
  const surDisque = await fs.readFile(path.join(PRIVATE_DIR, storedName));
  return dechiffrer(surDisque);
}

export async function deletePrivateDocument(storedName: string | null | undefined) {
  if (!storedName) return;
  try {
    assertSafeName(storedName);
  } catch {
    return;
  }
  await fs.rm(path.join(PRIVATE_DIR, storedName), { force: true });
}
