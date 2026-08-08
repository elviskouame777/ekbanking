import path from "node:path";
import fs from "node:fs/promises";
import PDFDocument from "pdfkit";
import { Prisma } from "@prisma/client";
import { UPLOADS_DIR, SHARED_DIR } from "./storage.js";
import { formatIban } from "./iban.js";

/**
 * Documents PDF remis au client : relevé de compte et attestation d'IBAN.
 *
 * pdfkit est choisi plutôt qu'un navigateur sans interface (puppeteer) : il pèse
 * quelques mégaoctets, démarre instantanément et tourne sans dépendance système —
 * ce qui compte sur un petit plan Render, où lancer Chromium n'est pas envisageable.
 *
 * Les polices intégrées (Helvetica) couvrent le latin-1 : les accents français
 * s'affichent correctement sans embarquer de fichier de police.
 */

const VERT = "#213A38";
const MENTHE = "#5CA785";
const CREME = "#F0EDDE";
const GRIS = "#666666";
const ENCRE = "#0C1414";

export interface MarqueBanque {
  nom: string;
  logoPath?: string | null; // URL publique (/uploads/… ou /shared/img/…)
  contactEmail?: string | null;
  contactPhone?: string | null;
  contactAddress?: string | null;
  /**
   * Interrupteur d'affichage du logo sur les PDF (réglage d'administration).
   * À false, le logo n'est même pas résolu : le document retombe sur le repli
   * TEXTE déjà codé (filigrane du nom incliné, nom en en-tête). Aucun document
   * ne sort sans marque.
   * Absent = true, pour que tout appelant qui l'ignore garde l'ancien rendu.
   */
  pdfLogoEnabled?: boolean;
  /**
   * « logo_seul » : l'en-tête ne porte que l'image.
   * « logo_et_nom » (défaut) : le nom de la banque est écrit à côté du logo.
   * Sans logo — absent, désactivé ou illisible — le nom est écrit dans les
   * deux cas : un en-tête sans marque du tout ne rendrait service à personne.
   */
  logoDisplayMode?: "logo_seul" | "logo_et_nom" | null;
}

/**
 * Logo réellement utilisable pour ce document : null si l'administrateur a
 * coupé l'interrupteur, si aucun fichier n'est renseigné, ou s'il est illisible.
 */
async function logoDuDocument(marque: MarqueBanque): Promise<string | null> {
  if (marque.pdfLogoEnabled === false) return null;
  return resoudreLogo(marque.logoPath);
}

/** Le nom de la banque doit-il être écrit à côté du logo ? */
function nomAvecLogo(marque: MarqueBanque): boolean {
  return marque.logoDisplayMode !== "logo_seul";
}

/**
 * Résout une URL d'image du site vers un chemin disque lisible.
 * Renvoie null si l'image est hors des dossiers autorisés, absente, ou en SVG
 * (pdfkit ne sait pas dessiner du SVG — dans ce cas le document se rabat sur le texte).
 */
async function resoudreLogo(url?: string | null): Promise<string | null> {
  if (!url) return null;
  if (url.toLowerCase().endsWith(".svg")) return null;

  let fichier: string | null = null;
  if (url.startsWith("/uploads/")) {
    const nom = path.basename(url);
    if (nom !== url.slice("/uploads/".length)) return null; // refuse toute traversée
    fichier = path.join(UPLOADS_DIR, nom);
  } else if (url.startsWith("/shared/img/")) {
    const nom = path.basename(url);
    if (nom !== url.slice("/shared/img/".length)) return null;
    // Résolu depuis l'emplacement du code, jamais depuis process.cwd() : en
    // production le serveur est démarré depuis un dossier de travail arbitraire.
    fichier = path.join(SHARED_DIR, "img", nom);
  }
  if (!fichier) return null;

  try {
    await fs.access(fichier);
    return fichier;
  } catch {
    return null;
  }
}

function euros(montant: Prisma.Decimal | string | number, devise: string) {
  const n = new Prisma.Decimal(montant).toFixed(2);
  // Séparateur de milliers à la française, sans dépendre de Intl côté serveur.
  const [entier, dec] = n.split(".");
  const espace = entier!.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${espace},${dec} ${devise}`;
}

function dateFr(d: Date) {
  return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function dateHeureFr(d: Date) {
  return `${dateFr(d)} à ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`;
}

/** Assemble le flux pdfkit en un Buffer. */
function versBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const morceaux: Buffer[] = [];
    doc.on("data", (c: Buffer) => morceaux.push(c));
    doc.on("end", () => resolve(Buffer.concat(morceaux)));
    doc.on("error", reject);
    doc.end();
  });
}

/** Filigrane : le logo très pâle, centré, sous le contenu. */
function poserFiligrane(doc: PDFKit.PDFDocument, logo: string | null, nomBanque: string) {
  const { width, height } = doc.page;
  doc.save();
  doc.opacity(0.06);
  if (logo) {
    const taille = Math.min(width, height) * 0.6;
    try {
      doc.image(logo, (width - taille) / 2, (height - taille) / 2, {
        fit: [taille, taille],
        align: "center",
        valign: "center",
      });
    } catch {
      /* image illisible : on retombe sur le filigrane texte ci-dessous */
    }
  } else {
    doc
      .fontSize(72)
      .fillColor(VERT)
      .font("Helvetica-Bold")
      .rotate(-30, { origin: [width / 2, height / 2] })
      .text(nomBanque, 0, height / 2 - 40, { width, align: "center" })
      .rotate(30, { origin: [width / 2, height / 2] });
  }
  doc.opacity(1);
  doc.restore();
}

/**
 * En-tête commun : marque à gauche, intitulé du document à droite.
 *
 * La marque est, selon le réglage « mode d'affichage du logo » : le logo seul,
 * ou le logo suivi du nom. Sans logo utilisable, le nom est écrit seul — on ne
 * laisse jamais un en-tête sans marque.
 */
function poserEntete(
  doc: PDFKit.PDFDocument,
  marque: MarqueBanque,
  logo: string | null,
  titre: string
) {
  const y = 48;

  /* Largeur réellement occupée par l'intitulé, aligné à droite : le nom de la
     banque s'arrête avant, sinon les deux textes se chevaucheraient sur un
     document au titre long. */
  doc.fontSize(16).font("Helvetica");
  const largeurTitre = Math.min(doc.widthOfString(titre), doc.page.width - 96);

  let logoPose = false;
  let x = 48;
  if (logo) {
    try {
      doc.image(logo, x, y - 6, { fit: [120, 40] });
      logoPose = true;
      x += 128;
    } catch {
      /* image illisible : le nom écrit ci-dessous prend le relais */
    }
  }

  if (!logoPose) {
    doc.fontSize(20).fillColor(VERT).font("Helvetica-Bold").text(marque.nom, 48, y);
  } else if (nomAvecLogo(marque)) {
    const dispo = doc.page.width - 48 - largeurTitre - 12 - x;
    // Sous ~40 pt il ne resterait qu'un moignon de nom collé au titre : on
    // s'abstient plutôt que d'imprimer une bouillie.
    if (dispo >= 40) {
      doc
        .fontSize(20)
        .fillColor(VERT)
        .font("Helvetica-Bold")
        .text(marque.nom, x, y + 6, { width: dispo, lineBreak: false });
    }
  }

  doc
    .fontSize(16)
    .fillColor(ENCRE)
    .font("Helvetica")
    .text(titre, 48, y, { width: doc.page.width - 96, align: "right" });

  doc
    .moveTo(48, y + 52)
    .lineTo(doc.page.width - 48, y + 52)
    .lineWidth(1)
    .strokeColor(MENTHE)
    .stroke();

  doc.y = y + 72;
}

/** Pied de page : coordonnées de la banque et mention de non-signature. */
function poserPied(doc: PDFKit.PDFDocument, marque: MarqueBanque) {
  const y = doc.page.height - 68;
  doc
    .moveTo(48, y)
    .lineTo(doc.page.width - 48, y)
    .lineWidth(0.5)
    .strokeColor("#DDDDD8")
    .stroke();

  const contacts = [marque.contactAddress, marque.contactEmail, marque.contactPhone]
    .filter(Boolean)
    .join("  ·  ");

  doc.fontSize(7.5).fillColor(GRIS).font("Helvetica");
  if (contacts) doc.text(contacts, 48, y + 8, { width: doc.page.width - 96, align: "center" });
  doc.text(
    `${marque.nom} — document généré automatiquement le ${dateHeureFr(new Date())}. Édité sans signature manuscrite.`,
    48,
    y + (contacts ? 20 : 8),
    { width: doc.page.width - 96, align: "center" }
  );
}

/**
 * Identité du titulaire telle qu'elle est imprimée sur les documents.
 *
 * `numeroClient` est son identifiant de CONNEXION, déjà mis en forme lisible
 * (« 68 35 65 10 15 »). Il figure sur les documents parce que l'écran
 * d'inscription est le seul autre endroit où le client le voit une fois — et
 * qu'aucun serveur d'envoi d'email n'est branché sur cette banque pour le lui
 * rappeler. Facultatif : un dossier hérité sans numéro n'empêche pas d'éditer
 * un relevé, la ligne est simplement omise.
 */
export interface TitulaireDocument {
  nom: string;
  email: string;
  numeroClient?: string | null;
}

export interface DonneesReleve {
  marque: MarqueBanque;
  titulaire: TitulaireDocument;
  compte: {
    accountNumber: string;
    iban: string | null;
    type: string;
    currency: string;
    balance: Prisma.Decimal | string;
  };
  periode: { du: Date; au: Date };
  ecritures: Array<{
    createdAt: Date;
    type: string;
    amount: Prisma.Decimal | string;
    balanceAfter: Prisma.Decimal | string;
    note: string | null;
  }>;
}

/** Relevé de compte : identité, solde, puis le détail des écritures de la période. */
export async function genererReleve(d: DonneesReleve): Promise<Buffer> {
  const logo = await logoDuDocument(d.marque);
  const doc = new PDFDocument({ size: "A4", margin: 48, bufferPages: true });

  poserFiligrane(doc, logo, d.marque.nom);
  poserEntete(doc, d.marque, logo, "Relevé de compte");

  // ── Bloc identité ────────────────────────────────────
  const hautBloc = doc.y;
  doc.fontSize(9).fillColor(GRIS).font("Helvetica").text("TITULAIRE", 48, hautBloc);
  doc.fontSize(11).fillColor(ENCRE).font("Helvetica-Bold").text(d.titulaire.nom, 48, hautBloc + 13);
  doc.fontSize(9).fillColor(GRIS).font("Helvetica").text(d.titulaire.email, 48, hautBloc + 28);
  if (d.titulaire.numeroClient) {
    doc
      .fontSize(9)
      .fillColor(GRIS)
      .font("Helvetica")
      .text(`N° client ${d.titulaire.numeroClient}`, 48, hautBloc + 41);
  }

  const colonne = doc.page.width / 2 + 10;
  doc.fontSize(9).fillColor(GRIS).text("COMPTE", colonne, hautBloc);
  doc
    .fontSize(11)
    .fillColor(ENCRE)
    .font("Helvetica-Bold")
    .text(d.compte.accountNumber, colonne, hautBloc + 13);
  if (d.compte.iban) {
    doc
      .fontSize(9)
      .fillColor(GRIS)
      .font("Helvetica")
      .text(`IBAN ${formatIban(d.compte.iban)}`, colonne, hautBloc + 28);
  }

  // ── Bandeau période + solde ──────────────────────────
  // + 68 et non + 54 : le bloc identité porte une 4e ligne (le numéro client).
  const yBandeau = hautBloc + 68;
  doc.roundedRect(48, yBandeau, doc.page.width - 96, 46, 6).fill(CREME);
  doc
    .fontSize(9)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(
      `Période du ${dateFr(d.periode.du)} au ${dateFr(d.periode.au)}`,
      60,
      yBandeau + 11
    );
  doc.fontSize(9).fillColor(GRIS).text("SOLDE AU TERME DE LA PÉRIODE", 60, yBandeau + 26);
  doc
    .fontSize(15)
    .fillColor(VERT)
    .font("Helvetica-Bold")
    .text(euros(d.compte.balance, d.compte.currency), 48, yBandeau + 15, {
      width: doc.page.width - 108,
      align: "right",
    });

  doc.y = yBandeau + 66;

  // ── Tableau des écritures ────────────────────────────
  const X = { date: 48, libelle: 118, debit: 330, credit: 405, solde: 480 };
  const LARGEUR = { debit: 68, credit: 68, solde: 70 };

  const enTeteTableau = () => {
    const y = doc.y;
    doc.fontSize(8).fillColor(GRIS).font("Helvetica-Bold");
    doc.text("DATE", X.date, y);
    doc.text("LIBELLÉ", X.libelle, y);
    doc.text("DÉBIT", X.debit, y, { width: LARGEUR.debit, align: "right" });
    doc.text("CRÉDIT", X.credit, y, { width: LARGEUR.credit, align: "right" });
    doc.text("SOLDE", X.solde, y, { width: LARGEUR.solde, align: "right" });
    doc
      .moveTo(48, y + 12)
      .lineTo(doc.page.width - 48, y + 12)
      .lineWidth(0.5)
      .strokeColor(VERT)
      .stroke();
    doc.y = y + 18;
  };
  enTeteTableau();

  if (!d.ecritures.length) {
    doc
      .fontSize(10)
      .fillColor(GRIS)
      .font("Helvetica-Oblique")
      .text("Aucune opération sur la période sélectionnée.", 48, doc.y + 10, {
        width: doc.page.width - 96,
        align: "center",
      });
  }

  for (const e of d.ecritures) {
    // Saut de page avant de déborder sur le pied.
    if (doc.y > doc.page.height - 110) {
      doc.addPage();
      poserFiligrane(doc, logo, d.marque.nom);
      poserEntete(doc, d.marque, logo, "Relevé de compte (suite)");
      enTeteTableau();
    }

    const y = doc.y;
    const credit = e.type === "CREDIT";
    doc.fontSize(8.5).fillColor(ENCRE).font("Helvetica");
    doc.text(dateFr(e.createdAt), X.date, y);

    const libelle = e.note || (credit ? "Crédit" : "Débit");
    doc.text(libelle, X.libelle, y, { width: X.debit - X.libelle - 8, ellipsis: true, height: 11 });

    doc.text(credit ? "" : euros(e.amount, d.compte.currency), X.debit, y, {
      width: LARGEUR.debit,
      align: "right",
    });
    doc.text(credit ? euros(e.amount, d.compte.currency) : "", X.credit, y, {
      width: LARGEUR.credit,
      align: "right",
    });
    doc
      .fillColor(GRIS)
      .text(euros(e.balanceAfter, d.compte.currency), X.solde, y, {
        width: LARGEUR.solde,
        align: "right",
      });

    doc.y = y + 15;
    doc
      .moveTo(48, doc.y - 3)
      .lineTo(doc.page.width - 48, doc.y - 3)
      .lineWidth(0.25)
      .strokeColor("#E4E1DA")
      .stroke();
  }

  // Pied sur toutes les pages produites.
  const plage = doc.bufferedPageRange();
  for (let i = plage.start; i < plage.start + plage.count; i++) {
    doc.switchToPage(i);
    poserPied(doc, d.marque);
  }

  return versBuffer(doc);
}

export interface DonneesIban {
  marque: MarqueBanque;
  /**
   * Le numéro client n'est PAS imprimé sur ce document : il est remis à des
   * tiers (employeur, organisme payeur), qui n'ont pas à connaître l'identifiant
   * de connexion du titulaire. Il figure sur le relevé, document personnel.
   */
  titulaire: TitulaireDocument;
  compte: {
    accountNumber: string;
    iban: string;
    currency: string;
    type: string;
  };
  bic?: string | null;
}

/**
 * Attestation d'IBAN (équivalent RIB) : le document que le client transmet à un
 * employeur ou à un organisme pour être payé. Logo en filigrane, coordonnées en
 * gros caractères, zone détachable.
 */
export async function genererAttestationIban(d: DonneesIban): Promise<Buffer> {
  const logo = await logoDuDocument(d.marque);
  const doc = new PDFDocument({ size: "A4", margin: 48, bufferPages: true });

  poserFiligrane(doc, logo, d.marque.nom);
  poserEntete(doc, d.marque, logo, "Attestation d'identité bancaire");

  doc
    .fontSize(10)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(
      `${d.marque.nom} atteste que le compte désigné ci-dessous est ouvert dans ses livres au nom du titulaire suivant.`,
      48,
      doc.y,
      { width: doc.page.width - 96 }
    );

  doc.moveDown(1.2);

  // ── Encadré principal ────────────────────────────────
  const y0 = doc.y;
  const largeur = doc.page.width - 96;
  const hauteur = 190;
  doc.roundedRect(48, y0, largeur, hauteur, 8).lineWidth(1).strokeColor(VERT).stroke();
  doc.roundedRect(48, y0, largeur, 30, 8).fill(VERT);
  doc
    .fontSize(10)
    .fillColor("#FFFFFF")
    .font("Helvetica-Bold")
    .text("COORDONNÉES BANCAIRES", 60, y0 + 10);

  const ligne = (libelle: string, valeur: string, y: number, gras = false) => {
    doc.fontSize(8.5).fillColor(GRIS).font("Helvetica").text(libelle, 62, y);
    doc
      .fontSize(gras ? 12 : 10)
      .fillColor(ENCRE)
      .font(gras ? "Helvetica-Bold" : "Helvetica")
      .text(valeur, 62, y + 12, { width: largeur - 28 });
  };

  ligne("TITULAIRE DU COMPTE", d.titulaire.nom, y0 + 44);
  ligne("IBAN", formatIban(d.compte.iban), y0 + 82, true);
  ligne("NUMÉRO DE COMPTE INTERNE", d.compte.accountNumber, y0 + 124);

  const colonneD = 48 + largeur / 2 + 10;
  doc.fontSize(8.5).fillColor(GRIS).font("Helvetica").text("DEVISE DU COMPTE", colonneD, y0 + 124);
  doc
    .fontSize(10)
    .fillColor(ENCRE)
    .font("Helvetica")
    .text(d.compte.currency, colonneD, y0 + 136);

  if (d.bic) {
    doc.fontSize(8.5).fillColor(GRIS).font("Helvetica").text("BIC", colonneD, y0 + 82);
    doc.fontSize(10).fillColor(ENCRE).text(d.bic, colonneD, y0 + 94);
  }

  doc.y = y0 + hauteur + 24;

  // ── Avertissement de portée ──────────────────────────
  const yAvert = doc.y;
  doc.roundedRect(48, yAvert, largeur, 62, 6).fill(CREME);
  doc
    .fontSize(8.5)
    .fillColor(ENCRE)
    .font("Helvetica-Bold")
    .text("Portée de ce document", 62, yAvert + 10);
  doc
    .fontSize(8)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(
      `Ces coordonnées identifient un compte tenu par ${d.marque.nom}. Toute opération est soumise à la validation ` +
        `d'un administrateur de l'établissement. Ce document est délivré à la demande du titulaire et ne vaut pas ` +
        `attestation de solvabilité.`,
      62,
      yAvert + 24,
      { width: largeur - 28 }
    );

  doc.y = yAvert + 84;
  doc
    .fontSize(9)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(`Délivré le ${dateFr(new Date())} à l'attention de ${d.titulaire.nom}.`, 48, doc.y, {
      width: largeur,
      align: "right",
    });

  const plage = doc.bufferedPageRange();
  for (let i = plage.start; i < plage.start + plage.count; i++) {
    doc.switchToPage(i);
    poserPied(doc, d.marque);
  }

  return versBuffer(doc);
}
