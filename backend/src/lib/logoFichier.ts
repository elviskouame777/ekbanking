import fs from "node:fs/promises";
import path from "node:path";
import { UPLOADS_DIR, SHARED_DIR } from "./storage.js";

/**
 * VISUELS DE MARQUE — OÙ ILS VIVENT SUR LE DISQUE, ET COMMENT SAVOIR QU'ILS
 * N'Y SONT PAS.
 * ─────────────────────────────────────────────────────────────────────────────
 * lib/mailer.ts et lib/pdf.ts résolvaient chacun, de leur côté, l'URL
 * enregistrée en administration (« /uploads/logo.png ») vers un fichier du
 * disque. Deux copies de la même liste blanche : le jour où l'une se durcit,
 * l'autre reste ouverte. La résolution est donc écrite ICI, une fois, et les
 * deux l'appellent. Chacun garde en revanche SA règle de format — un GIF
 * s'envoie dans un e-mail mais ne se dessine pas dans un PDF, un SVG ne fait ni
 * l'un ni l'autre — parce que ces règles-là ne sont pas les mêmes.
 *
 * ── LE PROBLÈME QUE CE FICHIER EXISTE POUR RÉSOUDRE ─────────────────────────
 * Un logo peut être PARFAITEMENT configuré en administration et ABSENT du
 * disque : l'URL est un simple texte, rien n'a jamais vérifié que le fichier
 * existe. Les courriers et les PDF retombent alors, en silence, sur leur repli
 * texte — qui est le bon comportement et ne change pas. Ce qui manquait, c'est
 * de le DIRE : à l'administrateur sur son écran (routes/adminSite.ts), et dans
 * le journal du serveur quand un envoi retombe réellement sur le repli.
 *
 * ⚠️ Rien ici ne LÈVE ni ne bloque : un logo manquant n'a jamais empêché et ne
 * doit jamais empêcher un courrier de partir ou un relevé de s'imprimer.
 */

/**
 * Les deux seules racines d'où un visuel peut être lu.
 *
 *   • /uploads/    → les fichiers téléversés par l'administrateur (disque
 *                    persistant en production, cf. lib/storage.ts) ;
 *   • /shared/img/ → les images livrées avec le code.
 *
 * Conséquence VOULUE : une URL absolue vers un tiers
 * (« https://exemple.net/logo.png ») n'est pas résolue. Dans un e-mail, elle
 * ferait fuiter à ce tiers l'adresse IP et l'heure d'ouverture de chaque client
 * de la banque ; dans un PDF, elle n'est de toute façon pas lisible depuis le
 * disque.
 */
const DOSSIERS_PUBLICS: ReadonlyArray<readonly [string, string]> = [
  ["/uploads/", UPLOADS_DIR],
  ["/shared/img/", path.join(SHARED_DIR, "img")],
];

export interface PlaceMedia {
  /** Chemin ABSOLU du fichier sur le disque. */
  fichier: string;
  /** Chemin public correspondant, nom de fichier encodé pour l'URL. */
  chemin: string;
  /** Extension en minuscules, point compris (« .png »), ou "" s'il n'y en a pas. */
  extension: string;
}

/**
 * Résout l'URL enregistrée en administration vers un fichier du disque, ou null.
 *
 * Le nom doit être un nom de fichier SIMPLE : tout sous-dossier et toute
 * traversée « ../ » sont refusés. Le nom est encodé pour l'URL, jamais pour le
 * disque — un logo appelé « mon logo.png » doit rester lisible des deux côtés.
 *
 * Ne touche PAS au disque : cette fonction ne dit pas si le fichier existe,
 * seulement où il devrait être. C'est mediaExiste() qui va voir.
 */
export function situerMedia(url: string | null | undefined): PlaceMedia | null {
  const brut = (url ?? "").trim();
  if (!brut) return null;
  for (const [prefixe, racine] of DOSSIERS_PUBLICS) {
    if (!brut.startsWith(prefixe)) continue;
    const reste = brut.slice(prefixe.length);
    const nom = path.basename(reste);
    if (nom !== reste || nom === "" || nom === "." || nom === "..") return null;
    return {
      fichier: path.join(racine, nom),
      chemin: `${prefixe}${encodeURIComponent(nom)}`,
      extension: path.extname(nom).toLowerCase(),
    };
  }
  return null;
}

/** Le fichier est-il réellement là ? Ne lève jamais. */
export async function mediaExiste(fichier: string): Promise<boolean> {
  try {
    await fs.access(fichier);
    return true;
  } catch {
    return false;
  }
}

/* ─────────────────────────────────────────────────────────────
   Journal — dire une fois, pas mille
   ───────────────────────────────────────────────────────────── */

/**
 * Un même logo manquant se rencontre à CHAQUE courrier et à CHAQUE document.
 * Le signaler à chaque fois noierait le journal et n'apprendrait rien de plus :
 * un message par visuel et par heure suffit à ce qu'un exploitant le voie.
 */
const INTERVALLE_SIGNALEMENT_MS = 60 * 60 * 1000;

/** Bornée : au-delà, on repart de zéro plutôt que de laisser la table enfler. */
const MAX_SIGNALEMENTS_MEMORISES = 50;

const dernierSignalement = new Map<string, number>();

/**
 * Signale dans le journal du serveur qu'un visuel configuré n'a pas pu être
 * utilisé — et donc que le repli TEXTE a joué.
 *
 * Ce n'est PAS une panne : le courrier est parti, le document est sorti. C'est
 * un écart entre ce que l'administrateur croit avoir réglé et ce qui se produit,
 * et c'est exactement ce qui restait invisible jusqu'ici. L'écran
 * d'administration reste la vraie réponse (le journal d'un serveur ne se lit
 * pas tous les jours) ; cette trace sert à l'exploitant qui cherche pourquoi un
 * courrier est parti sans image.
 */
export function signalerVisuelIntrouvable(
  contexte: "email" | "pdf",
  url: string,
  motif: string
): void {
  const cle = `${contexte}|${url}|${motif}`;
  const maintenant = Date.now();
  const dernier = dernierSignalement.get(cle);
  if (dernier !== undefined && maintenant - dernier < INTERVALLE_SIGNALEMENT_MS) return;
  if (dernierSignalement.size >= MAX_SIGNALEMENTS_MEMORISES) dernierSignalement.clear();
  dernierSignalement.set(cle, maintenant);
  console.warn(
    `[marque] Logo « ${url} » inutilisable ${contexte === "email" ? "dans les e-mails" : "dans les PDF"} ` +
      `(${motif}) : le repli TEXTE est appliqué, le nom de la banque est écrit à la place de l'image. ` +
      `Rien n'est bloqué. Corrigez le visuel dans l'administration, écran « Site web ».`
  );
}
