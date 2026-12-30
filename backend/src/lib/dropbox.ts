import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Dropbox, réduit à ce que la sauvegarde demande.
 *
 * Connexion « PKCE sans adresse de retour » : Dropbox affiche un code que
 * l'administrateur recopie. Rien à déclarer par domaine et aucun secret
 * d'application à garder sur le serveur. L'application est de type « App
 * folder » : elle ne voit que son propre dossier.
 */

const JETONS = "https://api.dropboxapi.com/oauth2/token";
const API = "https://api.dropboxapi.com/2/";
const CONTENU = "https://content.dropboxapi.com/2/";
/** Multiple de 4 Mo, comme Dropbox l'exige pour un envoi en plusieurs fois. */
const MORCEAU = 8 * 1024 * 1024;
const DELAI_COURT = 30_000;
const DELAI_TRANSFERT = 10 * 60_000;

export class DropboxError extends Error {}

async function appeler(url: string, requete: RequestInit, delai = DELAI_COURT): Promise<Response> {
  let reponse: Response;
  try {
    reponse = await fetch(url, {
      ...requete,
      method: "POST",
      signal: AbortSignal.timeout(delai),
    });
  } catch {
    throw new DropboxError("Dropbox est injoignable pour le moment.");
  }
  if (reponse.ok) return reponse;
  const detail = await reponse.text().catch(() => "");
  if (/invalid_grant|invalid_access_token|expired_access_token/.test(detail)) {
    throw new DropboxError("Dropbox n'accepte plus cette connexion : reconnectez votre compte.");
  }
  if (/insufficient_space/.test(detail)) throw new DropboxError("Votre Dropbox est pleine.");
  if (/missing_scope/.test(detail)) {
    throw new DropboxError(
      "L'application Dropbox n'a pas les autorisations nécessaires (voir l'onglet Permissions)."
    );
  }
  throw new DropboxError(
    `Dropbox a refusé la demande (${reponse.status}) : ${detail.slice(0, 200)}`
  );
}

/* ─────────────────────────── LA CONNEXION ─────────────────────────── */

export function preparerConnexion(cle: string): { url: string; verificateur: string } {
  const verificateur = crypto.randomBytes(48).toString("base64url");
  const parametres = new URLSearchParams({
    client_id: cle,
    response_type: "code",
    code_challenge: crypto.createHash("sha256").update(verificateur).digest("base64url"),
    code_challenge_method: "S256",
    token_access_type: "offline",
  });
  return { url: `https://www.dropbox.com/oauth2/authorize?${parametres}`, verificateur };
}

async function demanderJeton(parametres: Record<string, string>) {
  const reponse = await appeler(JETONS, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(parametres).toString(),
  });
  return (await reponse.json()) as { access_token: string; refresh_token?: string };
}

export async function echangerCode(cle: string, code: string, verificateur: string) {
  const jetons = await demanderJeton({
    grant_type: "authorization_code",
    client_id: cle,
    code,
    code_verifier: verificateur,
  });
  if (!jetons.refresh_token) throw new DropboxError("Dropbox n'a pas donné d'accès durable.");
  return { acces: jetons.access_token, durable: jetons.refresh_token };
}

export async function jetonAcces(cle: string, durable: string): Promise<string> {
  const jetons = await demanderJeton({
    grant_type: "refresh_token",
    client_id: cle,
    refresh_token: durable,
  });
  return jetons.access_token;
}

/* ──────────────────────────── LES FICHIERS ──────────────────────────── */

async function commande<T>(acces: string, route: string, corps?: object): Promise<T> {
  const reponse = await appeler(API + route, {
    headers: {
      Authorization: `Bearer ${acces}`,
      ...(corps ? { "Content-Type": "application/json" } : {}),
    },
    body: corps ? JSON.stringify(corps) : undefined,
  });
  return (await reponse.json()) as T;
}

function contenu(acces: string, route: string, argument: object, corps?: Buffer) {
  return appeler(
    CONTENU + route,
    {
      headers: {
        Authorization: `Bearer ${acces}`,
        "Dropbox-API-Arg": JSON.stringify(argument),
        ...(corps ? { "Content-Type": "application/octet-stream" } : {}),
      },
      body: corps ? new Uint8Array(corps) : undefined,
    },
    DELAI_TRANSFERT
  );
}

export async function nomDuCompte(acces: string): Promise<string> {
  const compte = await commande<{ email?: string; name?: { display_name?: string } }>(
    acces,
    "users/get_current_account"
  );
  return compte.email || compte.name?.display_name || "compte Dropbox";
}

/** Envoie un fichier local, en plusieurs fois s'il est gros. */
export async function envoyerFichier(acces: string, nom: string, source: string): Promise<void> {
  const { size } = await fs.stat(source);
  const destination = { path: `/${nom}`, mode: "overwrite", mute: true };
  const fichier = await fs.open(source, "r");
  try {
    const morceau = async (position: number) => {
      const bloc = Buffer.alloc(Math.min(MORCEAU, size - position));
      await fichier.read(bloc, 0, bloc.length, position);
      return bloc;
    };
    if (size <= MORCEAU) {
      await contenu(acces, "files/upload", destination, await morceau(0));
      return;
    }
    const debut = await contenu(
      acces,
      "files/upload_session/start",
      { close: false },
      await morceau(0)
    );
    const { session_id } = (await debut.json()) as { session_id: string };
    let position = MORCEAU;
    for (; position + MORCEAU < size; position += MORCEAU) {
      await contenu(
        acces,
        "files/upload_session/append_v2",
        { cursor: { session_id, offset: position }, close: false },
        await morceau(position)
      );
    }
    await contenu(
      acces,
      "files/upload_session/finish",
      { cursor: { session_id, offset: position }, commit: destination },
      await morceau(position)
    );
  } finally {
    await fichier.close();
  }
}

export interface FichierDistant {
  nom: string;
  taille: number;
  date: string;
}

/** Les sauvegardes du dossier de l'application, de la plus récente à la plus ancienne. */
export async function listerSauvegardes(acces: string): Promise<FichierDistant[]> {
  type Page = {
    entries: { ".tag": string; name: string; size: number; server_modified: string }[];
    cursor: string;
    has_more: boolean;
  };
  let page = await commande<Page>(acces, "files/list_folder", { path: "" });
  const entrees = [...page.entries];
  while (page.has_more) {
    page = await commande<Page>(acces, "files/list_folder/continue", { cursor: page.cursor });
    entrees.push(...page.entries);
  }
  return entrees
    .filter((e) => e[".tag"] === "file" && e.name.endsWith(".obk"))
    .map((e) => ({ nom: e.name, taille: e.size, date: e.server_modified }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function telechargerFichier(
  acces: string,
  nom: string,
  destination: string
): Promise<void> {
  const reponse = await contenu(acces, "files/download", { path: `/${nom}` });
  await pipeline(
    Readable.fromWeb(reponse.body as import("node:stream/web").ReadableStream),
    createWriteStream(destination, { mode: 0o600 })
  );
}

export async function supprimerFichier(acces: string, nom: string): Promise<void> {
  await commande(acces, "files/delete_v2", { path: `/${nom}` });
}
