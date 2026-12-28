/**
 * Écriture dans les documents PDF selon la langue.
 *
 * · fr, en, es, de : Helvetica, intégrée à pdfkit, comme depuis toujours ;
 * · el, ar : DejaVu (backend/assets/fonts), car Helvetica ignore ces alphabets ;
 * · ar : la page est en miroir et le texte s'écrit de droite à gauche.
 *
 * pdfkit lie bien les lettres arabes d'un mot, mais range les mots de gauche à
 * droite. On compose donc ici les lignes arabes mot par mot.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Langue } from "./formats.js";

const POLICES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets/fonts");

export interface OptionsTexte {
  width?: number;
  align?: "left" | "center" | "right";
  lineBreak?: boolean;
  ellipsis?: boolean;
  height?: number;
}

/** Un fragment sans espace d'une seule écriture. */
interface Morceau {
  texte: string;
  sens: "rtl" | "ltr" | "neutre";
  espaceAvant: boolean;
}

const ARABE = "\\u0600-\\u06FF\\u0750-\\u077F\\uFB50-\\uFDFF\\uFE70-\\uFEFF";
const LETTRE = "A-Za-z0-9\\u00C0-\\u024F\\u0370-\\u03FF";
const FRAGMENTS = new RegExp(
  // Un signe collé devant un chiffre fait partie du nombre (« -500 »).
  `([${ARABE}]+)|((?:[+\\-](?=[0-9]))?[${LETTRE}]+(?:[.,:/\\-'’][${LETTRE}]+)*)|([^${ARABE}${LETTRE}])`,
  "g"
);
const MIROIRS: Record<string, string> = { "(": ")", ")": "(", "«": "»", "»": "«" };

/** Découpe un paragraphe et décide du sens de chaque signe de ponctuation. */
function decouper(paragraphe: string): Morceau[] {
  const morceaux: Morceau[] = [];
  for (const mot of paragraphe.split(" ")) {
    let premier = true;
    for (const m of mot.matchAll(FRAGMENTS)) {
      morceaux.push({
        texte: m[0],
        sens: m[1] ? "rtl" : m[2] ? "ltr" : "neutre",
        espaceAvant: premier && morceaux.length > 0,
      });
      premier = false;
    }
  }
  // Un signe prend le sens de ses voisins s'ils sont d'accord, sinon celui de la
  // page (de droite à gauche).
  for (let i = 0; i < morceaux.length; i++) {
    if (morceaux[i]!.sens !== "neutre") continue;
    let fin = i;
    while (fin < morceaux.length && morceaux[fin]!.sens === "neutre") fin++;
    const avant = i > 0 ? morceaux[i - 1]!.sens : "rtl";
    const apres = fin < morceaux.length ? morceaux[fin]!.sens : "rtl";
    const sens = avant === "ltr" && apres === "ltr" ? "ltr" : "rtl";
    for (let j = i; j < fin; j++) {
      const signe = morceaux[j]!;
      signe.sens = sens;
      if (sens === "rtl") signe.texte = MIROIRS[signe.texte] ?? signe.texte;
    }
    i = fin - 1;
  }
  return morceaux;
}

export class Plume {
  readonly rtl: boolean;
  readonly normale: string;
  readonly grasse: string;
  readonly italique: string;

  constructor(
    private readonly doc: PDFKit.PDFDocument,
    langue: Langue
  ) {
    this.rtl = langue === "ar";
    if (langue === "ar" || langue === "el") {
      doc.registerFont("ek", path.join(POLICES, "DejaVuSans.ttf"));
      doc.registerFont("ek-gras", path.join(POLICES, "DejaVuSans-Bold.ttf"));
      this.normale = "ek";
      this.grasse = "ek-gras";
      this.italique = "ek";
    } else {
      this.normale = "Helvetica";
      this.grasse = "Helvetica-Bold";
      this.italique = "Helvetica-Oblique";
    }
  }

  /** Abscisse d'un élément de largeur donnée, en miroir de droite à gauche. */
  x(x: number, largeur = 0): number {
    return this.rtl ? this.doc.page.width - x - largeur : x;
  }

  private largeurDe(texte: string): number {
    return this.doc.widthOfString(texte);
  }

  private largeurLigne(ligne: Morceau[]): number {
    const espace = this.largeurDe(" ");
    return ligne.reduce(
      (total, m, i) => total + this.largeurDe(m.texte) + (i && m.espaceAvant ? espace : 0),
      0
    );
  }

  /** Coupe aux espaces quand la ligne dépasse la largeur. */
  private lignes(texte: string, largeur: number): Morceau[][] {
    const resultat: Morceau[][] = [];
    for (const paragraphe of texte.split("\n")) {
      let ligne: Morceau[] = [];
      const morceaux = decouper(paragraphe);
      for (let i = 0; i < morceaux.length;) {
        let fin = i + 1;
        while (fin < morceaux.length && !morceaux[fin]!.espaceAvant) fin++;
        const mot = morceaux.slice(i, fin);
        if (ligne.length && this.largeurLigne([...ligne, ...mot]) > largeur) {
          resultat.push(ligne);
          ligne = [];
        }
        ligne.push(...mot);
        i = fin;
      }
      resultat.push(ligne);
    }
    return resultat;
  }

  /** Dessine une ligne dont le bord droit est en `droite`. */
  private tracerLigne(ligne: Morceau[], droite: number, y: number): void {
    const espace = this.largeurDe(" ");
    const poser = (texte: string, x: number) => this.doc.text(texte, x, y, { lineBreak: false });
    let curseur = droite;
    for (let i = 0; i < ligne.length;) {
      let fin = i + 1;
      while (fin < ligne.length && ligne[fin]!.sens === ligne[i]!.sens) fin++;
      const serie = ligne.slice(i, fin);
      if (i && serie[0]!.espaceAvant) curseur -= espace;
      if (serie[0]!.sens === "ltr") {
        // Noms, IBAN, montants : de gauche à droite, au sein de la ligne arabe.
        curseur -= this.largeurLigne(serie);
        let x = curseur;
        serie.forEach((m, j) => {
          if (j && m.espaceAvant) x += espace;
          poser(m.texte, x);
          x += this.largeurDe(m.texte);
        });
      } else {
        serie.forEach((m, j) => {
          if (j && m.espaceAvant) curseur -= espace;
          curseur -= this.largeurDe(m.texte);
          poser(m.texte, curseur);
        });
      }
      i = fin;
    }
  }

  private largeurParDefaut(x: number): number {
    return this.doc.page.width - this.doc.page.margins.right - x;
  }

  ecrire(texte: string, x: number, y: number, options: OptionsTexte = {}): void {
    if (!this.rtl) {
      this.doc.text(texte, x, y, options);
      return;
    }
    const largeur = options.width ?? this.largeurParDefaut(x);
    const gauche = this.x(x, largeur);
    const hauteurLigne = this.doc.currentLineHeight(true);
    let lignes = this.lignes(texte, options.lineBreak === false ? Infinity : largeur);
    if (options.ellipsis && options.height) {
      const place = Math.max(1, Math.floor(options.height / hauteurLigne));
      if (lignes.length > place) {
        lignes = lignes.slice(0, place);
        const derniere = lignes[place - 1]!;
        derniere.push({ texte: "…", sens: "rtl", espaceAvant: false });
        while (derniere.length > 1 && this.largeurLigne(derniere) > largeur) {
          derniere.splice(derniere.length - 2, 1);
        }
      }
    }
    lignes.forEach((ligne, i) => {
      const prise = this.largeurLigne(ligne);
      // Miroir : « à gauche » (le défaut) devient « à droite ».
      const droite =
        options.align === "right"
          ? gauche + prise
          : options.align === "center"
            ? gauche + (largeur + prise) / 2
            : gauche + largeur;
      this.tracerLigne(ligne, droite, y + i * hauteurLigne);
    });
    this.doc.y = y + lignes.length * hauteurLigne;
  }

  hauteur(texte: string, largeur: number): number {
    if (!this.rtl) return this.doc.heightOfString(texte, { width: largeur });
    return this.lignes(texte, largeur).length * this.doc.currentLineHeight(true);
  }

  /** Largeur d'un texte tenant sur une ligne. */
  largeur(texte: string): number {
    return this.rtl ? this.largeurLigne(decouper(texte)) : this.largeurDe(texte);
  }
}
