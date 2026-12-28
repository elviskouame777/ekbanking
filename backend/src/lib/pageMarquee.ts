/**
 * Prépare une page HTML avec la banque de l'adresse demandée.
 *
 * Les pages sont écrites avec « OpenBanking » et le thème d'origine. Sans cela,
 * ils s'affichent à chaque chargement, le temps que le navigateur aille chercher
 * la configuration.
 */

const SCRIPT = "/shared/site-config.js";
const JETON = "OpenBanking";

/* La page reste invisible jusqu'à ce que site-config.js ait posé la marque et la
   langue. Le délai de secours garantit qu'elle s'affiche quoi qu'il arrive, et
   sans JavaScript la classe n'est jamais posée. */
const MASQUE =
  "<style>html.ek-attente body{opacity:0!important}</style>" +
  '<script>document.documentElement.classList.add("ek-attente");' +
  'setTimeout(function(){document.documentElement.classList.remove("ek-attente")},3000)</script>';

export interface ConfigDePage {
  brand: { full: string; logoUrl?: string | null; faviconUrl?: string | null };
}

function echapperHtml(texte: string): string {
  return texte
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** JSON posé dans un <script> : aucun nom de banque ne doit pouvoir le refermer. */
function jsonDansScript(valeur: unknown): string {
  return JSON.stringify(valeur)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/* Mêmes adresses acceptées que dans shared/site-config.js. */
function adresseSure(valeur: string | null | undefined): string | null {
  const url = valeur?.trim();
  if (!url) return null;
  if (/^(https?:)?\/\//i.test(url) || /^data:image\//i.test(url)) return url;
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? null : url;
}

export function marquerPage(html: string, config: ConfigDePage): string {
  // Sans ce script, personne ne révélerait la page ni n'appliquerait le reste.
  if (!html.includes(SCRIPT) || !html.includes("</head>")) return html;

  // Les remplacements passent par des fonctions : un « $ » dans un nom reste un « $ ».
  let page = html.replace(/<head>/i, (balise) => balise + MASQUE);

  const nom = config.brand.full.trim();
  if (nom) {
    page = page.replace(/<title>([\s\S]*?)<\/title>/i, (_tout, titre: string) => {
      return `<title>${titre.split(JETON).join(echapperHtml(nom))}</title>`;
    });
  }

  let icone = "";
  const url = adresseSure(config.brand.faviconUrl) ?? adresseSure(config.brand.logoUrl);
  if (url) {
    let remplacee = false;
    page = page.replace(/(<link\s+rel="icon"[^>]*?href=")[^"]*(")/gi, (_tout, avant, apres) => {
      remplacee = true;
      return `${avant}${echapperHtml(url)}${apres}`;
    });
    if (!remplacee) icone = `<link rel="icon" href="${echapperHtml(url)}" />\n`;
  }

  // Juste avant </head> : les feuilles de la page sont lues, le thème passe après elles.
  const amorce =
    `${icone}<script>window.__EK_SITE__=${jsonDansScript(config)};</script>\n` +
    `<script src="${SCRIPT}"></script>\n`;
  return page.replace("</head>", () => `${amorce}</head>`);
}

/** Le fichier demandé, pour les seules pages des trois sites. */
export function pageDemandee(chemin: string): { dossier: string; fichier: string } | null {
  if (chemin === "/") return { dossier: "public-site", fichier: "index.html" };
  const m = /^\/(?:(app|admin)\/)?([a-z0-9-]+\.html)$/.exec(chemin);
  if (!m) return null;
  const dossier = m[1] === "app" ? "client-app" : m[1] === "admin" ? "admin-panel" : "public-site";
  return { dossier, fichier: m[2]! };
}
