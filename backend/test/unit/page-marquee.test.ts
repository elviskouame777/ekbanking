import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { marquerPage, pageDemandee } from "../../src/lib/pageMarquee.js";

/**
 * Les pages partent du serveur avec la banque de l'adresse : sans cela,
 * « OpenBanking » et son thème s'affichent avant ceux de la banque.
 */

const PAGE = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<title>Connexion — OpenBanking</title>
<link rel="icon" href="/shared/img/logo.svg" />
</head>
<body><script src="/shared/site-config.js"></script></body>
</html>`;

const atlas = { brand: { full: "AtlasBank", faviconUrl: "/brand/atlas/logo.svg" } };

describe("marquerPage", () => {
  it("met le nom et l'icône de la banque dès l'envoi", () => {
    const page = marquerPage(PAGE, atlas);
    expect(page).toContain("<title>Connexion — AtlasBank</title>");
    expect(page).toContain('<link rel="icon" href="/brand/atlas/logo.svg" />');
  });

  it("masque la page avant tout contenu et livre la configuration avant </head>", () => {
    const page = marquerPage(PAGE, atlas);
    expect(page.indexOf("ek-attente")).toBeLessThan(page.indexOf("<title>"));
    const livree = page.indexOf("window.__EK_SITE__=");
    expect(livree).toBeGreaterThan(-1);
    expect(livree).toBeLessThan(page.indexOf("</head>"));
  });

  it("ne laisse pas un nom de banque refermer le script ni injecter du HTML", () => {
    const page = marquerPage(PAGE, {
      brand: { full: "</script><img src=x>$& Bank", faviconUrl: "javascript:alert(1)" },
    });
    expect(page).not.toContain("<img src=x>");
    expect(page).toContain("\\u003c/script>");
    expect(page).toContain(
      "<title>Connexion — &lt;/script&gt;&lt;img src=x&gt;$&amp; Bank</title>"
    );
    expect(page).toContain('<link rel="icon" href="/shared/img/logo.svg" />');
  });

  it("laisse intacte une page qui ne charge pas la configuration", () => {
    const sans = "<html><head><title>OpenBanking</title></head><body></body></html>";
    expect(marquerPage(sans, atlas)).toBe(sans);
  });

  it("prépare toutes les pages du projet", () => {
    const racine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    for (const dossier of ["public-site", "client-app", "admin-panel"]) {
      const pages = fs.readdirSync(path.join(racine, dossier)).filter((f) => f.endsWith(".html"));
      for (const fichier of pages) {
        const page = marquerPage(
          fs.readFileSync(path.join(racine, dossier, fichier), "utf8"),
          atlas
        );
        // Une seule amorce, placée dans l'en-tête, juste avant sa fermeture.
        expect(page.split("window.__EK_SITE__=").length, fichier).toBe(2);
        expect(page.indexOf("window.__EK_SITE__="), fichier).toBeLessThan(page.indexOf("</head>"));
        expect(page.indexOf("ek-attente"), fichier).toBeLessThan(1000);
      }
    }
  });
});

describe("pageDemandee", () => {
  it("reconnaît les pages des trois sites", () => {
    expect(pageDemandee("/")).toEqual({ dossier: "public-site", fichier: "index.html" });
    expect(pageDemandee("/app/login.html")).toEqual({
      dossier: "client-app",
      fichier: "login.html",
    });
    expect(pageDemandee("/admin/site.html")).toEqual({
      dossier: "admin-panel",
      fichier: "site.html",
    });
  });

  it("ne sort jamais de ces dossiers", () => {
    for (const chemin of [
      "/app/../backend/x.html",
      "/app/%2e%2e/x.html",
      "/uploads/x.html",
      "/app/sous/x.html",
      "/.env",
      "/app/",
    ]) {
      expect(pageDemandee(chemin), chemin).toBeNull();
    }
  });
});
