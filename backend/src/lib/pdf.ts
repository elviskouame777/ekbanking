import PDFDocument from "pdfkit";
import { Prisma } from "@prisma/client";
import { situerMedia, mediaExiste, signalerVisuelIntrouvable } from "./logoFichier.js";
import { formatIban } from "./iban.js";

/**
 * Documents PDF remis au client : relevé de compte, attestation d'IBAN et avis
 * de virement.
 *
 * pdfkit est choisi plutôt qu'un navigateur sans interface (puppeteer) : il pèse
 * quelques mégaoctets, démarre instantanément et tourne sans dépendance système —
 * ce qui compte sur un petit plan Render, où lancer Chromium n'est pas envisageable.
 *
 * Les polices intégrées (Helvetica) couvrent le latin-1 : les accents français
 * s'affichent correctement sans embarquer de fichier de police.
 */

/* ═══════════════════════════════════════════════════════════════════════════
   PALETTE — ROUGE ET BLANC, AVEC DEUX ROUGES QUI NE SE CONFONDENT PAS

   Les documents de la banque passent en rouge et blanc (demande du client). Le
   piège est connu et il est sérieux : le rouge est DÉJÀ, dans ce fichier, la
   couleur du REFUS — c'est lui qui barre la page d'un avis de non-exécution.
   Repeindre l'identité en rouge sans rien faire d'autre ferait qu'un relevé de
   compte ordinaire aurait l'air d'un avertissement.

   Deux rouges, donc, séparés sur DEUX axes à la fois :

     1. LA LUMINANCE. L'ancien rouge de refus (#8E2C2C) ne pouvait pas rester :
        opposé à un rouge de marque franc il ne donne que 1,32:1 de contraste —
        l'œil ne sépare pas deux rouges aussi proches hors comparaison directe.
        Le rouge d'alerte est donc descendu à un bordeaux profond, qui donne
        2,06:1 face au rouge de marque. C'est cette valeur-là qui rend les deux
        rôles lisibles comme deux rôles.

     2. LE RÔLE, écrit noir sur blanc ci-dessous et respecté sans exception :
        le rouge de MARQUE ne peint que de l'IDENTITÉ (en-tête, filets, pavés de
        titre, cadres, filigrane) ; le rouge d'ALERTE ne peint que la mention
        diagonale et le filet du bandeau d'un ordre non exécuté.

   Et surtout : LA COULEUR NE PORTE JAMAIS SEULE L'INFORMATION. Le dispositif
   qui distingue les trois documents est textuel (titre du document, bandeauTitre,
   mention en toutes lettres — voir identiteAvis plus bas) ; la couleur ne fait
   que le doubler. Rien ici ne doit devenir le seul indice d'un statut.

   Contrastes mesurés (WCAG 2.1, sRGB) des couples réellement imprimés :
     blanc sur rouge de marque ......... 6,22:1  (AA texte normal : 4,5)
     rouge de marque sur blanc ......... 6,22:1
     encre sur bandeau rose ........... 15,69:1
     gris 8 pt sur bandeau rose ........ 4,83:1  (l'ancien crème donnait 4,89)
     filet d'alerte sur bandeau rose .. 10,79:1  (composant graphique : 3,0)
     filet d'attente (or) sur rose ..... 4,25:1
     filet neutre (exécuté) sur rose ... 6,56:1
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ROUGE DE MARQUE — l'identité de l'établissement, et RIEN D'AUTRE.
 * S'applique : filigrane texte, nom de la banque en en-tête, filet sous
 * l'en-tête, filet d'en-tête du tableau des écritures, pavés de titre
 * (« COORDONNÉES BANCAIRES », « DÉTAIL DE L'OPÉRATION »), cadres des encadrés,
 * intitulés « DONNEUR D'ORDRE » / « BÉNÉFICIAIRE ».
 * NE S'APPLIQUE JAMAIS à un montant, à un statut, ni à un avertissement.
 */
const ROUGE_MARQUE = "#C1121F";

/**
 * Teinte très pâle du rouge de marque : fond des bandeaux (période et solde,
 * portée du document, message de l'établissement). Remplace l'ancien crème
 * #F0EDDE, dont la chaleur jaune jurait sur du rouge et du blanc.
 * Choisi pour rendre le bandeau visible sur le papier (1,19:1, l'ancien crème
 * donnait 1,17) SANS coûter de lisibilité au texte de 8 pt qui s'y pose.
 */
const ROSE_PALE = "#FAE7E8";

/** Le papier, et le texte posé sur un aplat de marque. */
const BLANC = "#FFFFFF";

const GRIS = "#666666";
const ENCRE = "#0C1414";

/** Filet de séparation du pied de page. */
const FILET_PIED = "#DED7D7";
/** Filet entre deux écritures du relevé. */
const FILET_LIGNE = "#E7DFDF";

/**
 * INFORMATION NEUTRE — filet du bandeau de portée d'un virement EXÉCUTÉ.
 * Un gris chaud, désaturé : il ne peut être confondu ni avec le rouge de
 * marque ni avec le rouge d'alerte, qui sont l'un et l'autre saturés.
 * Pourquoi pas le rouge de marque ici : sur le seul document qui atteste un
 * paiement réellement effectué, un filet rouge se lirait comme un avertissement.
 * Pourquoi pas un vert de validation : les documents sont en rouge et blanc, et
 * l'état de l'ordre est déjà écrit en toutes lettres (« ÉTAT DE L'ORDRE :
 * Exécuté ») — la couleur n'a rien à ajouter, elle a seulement à ne pas mentir.
 */
const NEUTRE_INFO = "#57514E";

/**
 * ATTENTION — ordre enregistré mais pas encore exécuté. Inchangé.
 * L'or est un jaune-brun saturé : sa TEINTE le sépare des deux rouges même là
 * où sa luminance s'en approche.
 */
const OR = "#8A6A1C";

/**
 * ROUGE D'ALERTE — refus définitif (virement rejeté ou annulé), et RIEN D'AUTRE.
 * S'applique : la mention diagonale « VIREMENT NON EXECUTE » et le filet du
 * bandeau d'avertissement. Nulle part ailleurs.
 * Assombri par rapport à l'ancien #8E2C2C, qui ne se distinguait plus du rouge
 * de marque une fois celui-ci posé sur la même page (1,32:1). À 2,06:1 il se
 * distingue, et il reste à 10,79:1 sur le fond de bandeau où il est tracé.
 */
const ROUGE_ALERTE = "#6A040F";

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
 * Motif pour lequel le logo n'est pas imprimé. Hors « OK », chacun signifie que
 * le repli TEXTE joue (filigrane du nom incliné, nom écrit en en-tête) — ce qui
 * est le bon comportement, mais que rien ne disait.
 */
type MotifLogoPdf = "AUCUN" | "HORS_DOSSIERS" | "SVG" | "FICHIER_ABSENT" | "OK";

/**
 * Résout une URL d'image du site vers un chemin disque lisible.
 *
 * Renvoie le motif à côté du fichier : c'est ce qui permet à l'écran
 * d'administration de dire POURQUOI un document sort sans logo, au lieu de
 * laisser l'administrateur croire que son interrupteur suffit.
 *
 * La liste blanche des dossiers est PARTAGÉE avec lib/mailer.ts
 * (lib/logoFichier.ts) ; la règle du SVG, elle, est propre au PDF : pdfkit ne
 * sait pas dessiner du SVG.
 */
async function situerLogoPdf(
  url?: string | null
): Promise<{ fichier: string | null; motif: MotifLogoPdf }> {
  if (!url || !url.trim()) return { fichier: null, motif: "AUCUN" };
  const place = situerMedia(url);
  if (!place) return { fichier: null, motif: "HORS_DOSSIERS" };
  if (place.extension === ".svg") return { fichier: null, motif: "SVG" };
  if (!(await mediaExiste(place.fichier))) return { fichier: null, motif: "FICHIER_ABSENT" };
  return { fichier: place.fichier, motif: "OK" };
}

/**
 * Chemin disque du logo, ou null — le document se rabat alors sur le texte.
 * Le repli est INCHANGÉ ; seule s'y ajoute une trace au journal.
 */
async function resoudreLogo(url?: string | null): Promise<string | null> {
  const resolu = await situerLogoPdf(url);
  if (resolu.motif === "HORS_DOSSIERS" || resolu.motif === "FICHIER_ABSENT") {
    signalerVisuelIntrouvable(
      "pdf",
      String(url),
      resolu.motif === "HORS_DOSSIERS"
        ? "adresse hors des dossiers /uploads/ et /shared/img/"
        : "fichier absent du disque"
    );
  }
  return resolu.fichier;
}

/**
 * Le logo configuré est-il RÉELLEMENT imprimable dans les documents ?
 * Écrit pour l'écran d'administration (routes/adminSite.ts) : il appelle la
 * même résolution que les documents, jamais une copie.
 */
export async function diagnosticLogoPdf(
  logoUrl: string | null | undefined,
  pdfLogoEnabled: boolean
): Promise<{
  configure: boolean;
  /** L'interrupteur « logo sur les PDF » de l'administration. */
  activeParReglage: boolean;
  /** Le fichier est là et pdfkit saura le dessiner. */
  fichierUtilisable: boolean;
  /** Le logo sera-t-il imprimé, pour de bon ? */
  logoDansLesPdf: boolean;
  motif: MotifLogoPdf;
}> {
  const resolu = await situerLogoPdf(logoUrl);
  const fichierUtilisable = resolu.motif === "OK";
  return {
    configure: resolu.motif !== "AUCUN",
    activeParReglage: pdfLogoEnabled,
    fichierUtilisable,
    logoDansLesPdf: fichierUtilisable && pdfLogoEnabled,
    motif: resolu.motif,
  };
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
      .fillColor(ROUGE_MARQUE)
      .font("Helvetica-Bold")
      .rotate(-30, { origin: [width / 2, height / 2] })
      .text(nomBanque, 0, height / 2 - 40, { width, align: "center" })
      .rotate(30, { origin: [width / 2, height / 2] });
  }
  doc.opacity(1);
  doc.restore();
}

/**
 * Mention de statut barrant la page en diagonale, PAR-DESSUS le filigrane de
 * marque et SOUS le contenu.
 *
 * Helper DISTINCT de poserFiligrane, qu'on ne touche pas : la branche texte de
 * ce dernier ne se déclenche qu'en l'absence de logo et sert les deux documents
 * déjà en service. Ici la mention doit apparaître MÊME quand le logo est
 * présent — c'est tout son intérêt : un avis d'un virement non exécuté doit être
 * illisible comme preuve de paiement, y compris photocopié.
 *
 * Appelée après poserFiligrane et avant poserEntete, qui repositionne doc.y.
 */
function poserMentionDiagonale(doc: PDFKit.PDFDocument, texte: string, couleur: string) {
  const { width, height } = doc.page;
  doc.save();
  doc.opacity(0.12);
  doc
    .fontSize(44)
    .fillColor(couleur)
    .font("Helvetica-Bold")
    .rotate(-30, { origin: [width / 2, height / 2] })
    .text(texte, 0, height / 2 - 26, { width, align: "center" })
    .rotate(30, { origin: [width / 2, height / 2] });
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
    doc.fontSize(20).fillColor(ROUGE_MARQUE).font("Helvetica-Bold").text(marque.nom, 48, y);
  } else if (nomAvecLogo(marque)) {
    const dispo = doc.page.width - 48 - largeurTitre - 12 - x;
    // Sous ~40 pt il ne resterait qu'un moignon de nom collé au titre : on
    // s'abstient plutôt que d'imprimer une bouillie.
    if (dispo >= 40) {
      /* ⚠️ LE NOM RÉTRÉCIT PLUTÔT QUE DE SE COUPER EN DEUX.
         `lineBreak: false` ne retient PAS le retour à la ligne quand le mot
         ne tient pas : mesuré sur l'accusé de réception d'ordre de virement,
         dont l'intitulé est le plus long de tous les documents (286,7 pt à
         16 pt) et ne laisse que 72,5 pt au nom. « EPITOP » en fait 72,6 à
         20 pt : le flux du PDF portait deux blocs de texte, « EPITO » puis
         « P » une interligne plus bas. La marque de l'établissement sortait
         estropiée sur un document fait pour être montré à un tiers.
         Le défaut n'était pas propre à ce nom : tout nom de plus de six
         caractères environ débordait sur ce titre. */
      let taille = 20;
      doc.font("Helvetica-Bold").fontSize(taille);
      while (taille > 12 && doc.widthOfString(marque.nom) > dispo) {
        taille -= 1;
        doc.fontSize(taille);
      }
      if (doc.widthOfString(marque.nom) <= dispo) {
        // Recentré verticalement dans la hauteur qu'occupait le nom à 20 pt,
        // pour qu'un nom rétréci ne remonte pas au-dessus du logo.
        doc
          .fillColor(ROUGE_MARQUE)
          .text(marque.nom, x, y + 6 + (20 - taille) * 0.5, { width: dispo, lineBreak: false });
      }
      /* Toujours trop long à 12 pt : on n'imprime rien ici. Le logo, lui, est
         posé — la marque reste présente, elle n'est simplement pas doublée
         d'un nom illisible. */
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
    .strokeColor(ROUGE_MARQUE)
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
    .strokeColor(FILET_PIED)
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
  doc
    .fontSize(11)
    .fillColor(ENCRE)
    .font("Helvetica-Bold")
    .text(d.titulaire.nom, 48, hautBloc + 13);
  doc
    .fontSize(9)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(d.titulaire.email, 48, hautBloc + 28);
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
  doc.roundedRect(48, yBandeau, doc.page.width - 96, 46, 6).fill(ROSE_PALE);
  doc
    .fontSize(9)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(`Période du ${dateFr(d.periode.du)} au ${dateFr(d.periode.au)}`, 60, yBandeau + 11);
  doc
    .fontSize(9)
    .fillColor(GRIS)
    .text("SOLDE AU TERME DE LA PÉRIODE", 60, yBandeau + 26);
  /* ⚠️ LE SOLDE RESTE EN ENCRE, IL NE PASSE PAS AU ROUGE DE MARQUE.
     C'est le seul endroit du lot où la consigne « rouge et blanc » devait être
     refusée, et pour une raison bancaire, pas graphique : dans un relevé, un
     montant écrit en rouge se lit « compte débiteur ». Un client au solde
     créditeur ouvrirait son relevé sur un chiffre rouge. L'emphase est déjà
     portée par la taille (15 pt) et la graisse ; la teinte n'a rien à ajouter
     et pouvait, elle, faire dire au document le contraire de la vérité. */
  doc
    .fontSize(15)
    .fillColor(ENCRE)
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
      .strokeColor(ROUGE_MARQUE)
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
    doc.fillColor(GRIS).text(euros(e.balanceAfter, d.compte.currency), X.solde, y, {
      width: LARGEUR.solde,
      align: "right",
    });

    doc.y = y + 15;
    doc
      .moveTo(48, doc.y - 3)
      .lineTo(doc.page.width - 48, doc.y - 3)
      .lineWidth(0.25)
      .strokeColor(FILET_LIGNE)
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
  doc.roundedRect(48, y0, largeur, hauteur, 8).lineWidth(1).strokeColor(ROUGE_MARQUE).stroke();
  doc.roundedRect(48, y0, largeur, 30, 8).fill(ROUGE_MARQUE);
  doc
    .fontSize(10)
    .fillColor(BLANC)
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
  doc
    .fontSize(8.5)
    .fillColor(GRIS)
    .font("Helvetica")
    .text("DEVISE DU COMPTE", colonneD, y0 + 124);
  doc
    .fontSize(10)
    .fillColor(ENCRE)
    .font("Helvetica")
    .text(d.compte.currency, colonneD, y0 + 136);

  if (d.bic) {
    doc
      .fontSize(8.5)
      .fillColor(GRIS)
      .font("Helvetica")
      .text("BIC", colonneD, y0 + 82);
    doc
      .fontSize(10)
      .fillColor(ENCRE)
      .text(d.bic, colonneD, y0 + 94);
  }

  doc.y = y0 + hauteur + 24;

  // ── Avertissement de portée ──────────────────────────
  const yAvert = doc.y;
  doc.roundedRect(48, yAvert, largeur, 62, 6).fill(ROSE_PALE);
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

/* ═══════════════════════════════════════════════════════════════════════════
   AVIS DE VIREMENT

   QUESTION TRANCHÉE — un avis doit-il être téléchargeable pour un virement
   encore en attente ?  OUI, à TOUT statut, mais l'IDENTITÉ du document change
   avec le statut. Voici pourquoi.

   Restreindre le téléchargement aux seuls virements exécutés serait le réflexe
   prudent, mais il coûte deux choses. D'abord, le client n'aurait AUCUNE trace
   écrite de son ordre en cours, alors que la banque lui a déjà envoyé une
   référence par courrier — il pourrait citer ce numéro sans pouvoir montrer à
   quoi il correspond. Ensuite et surtout, il n'aurait rien à montrer quand son
   virement est REJETÉ ou ANNULÉ : c'est pourtant là que la preuve écrite lui
   sert le plus, pour justifier à son bénéficiaire que l'argent n'est PAS parti,
   sans avoir à lui ouvrir son espace client.

   Le piège réel n'est pas le téléchargement : c'est qu'un document intitulé
   « avis de virement » remis à un fournisseur vaut preuve de paiement, alors
   qu'un virement en attente peut encore être refusé — et OpenBanking valide à la
   main, donc la fenêtre se compte en jours, pas en secondes. On désamorce le
   piège en changeant le TITRE, pas en fermant la porte :

     · COMPLETED            → « Avis de virement » (le seul qui porte ce nom),
                              avec la date d'exécution ;
     · PENDING / BLOCKED    → « Accusé de réception d'ordre de virement »,
                              AUCUNE date d'exécution, bandeau visible et
                              mention « ORDRE NON EXÉCUTÉ » barrant la page ;
     · REJECTED / CANCELLED → « Avis de non-exécution », avec le motif et la
                              mention « VIREMENT NON EXÉCUTÉ ».

   Un document dont le titre n'est pas « avis de virement », qui l'écrit en
   toutes lettres dans un bandeau et qui le répète en diagonale sur toute la
   page ne peut pas être brandi comme preuve d'un paiement effectué — et le
   titulaire n'est privé d'aucune trace de sa propre opération.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Ce que le document DIT de lui-même, en fonction du statut du virement. */
export interface IdentiteAvis {
  /** Intitulé imprimé en en-tête et repris dans la notification. */
  titre: string;
  /** Mention barrant la page en diagonale, ou null quand le virement est exécuté. */
  mention: string | null;
  /** Titre du bandeau de portée. */
  bandeauTitre: string;
  /** Texte du bandeau de portée. */
  bandeauTexte: string;
  /**
   * Couleur de la mention diagonale et du filet du bandeau.
   *
   * ⚠️ TROIS VALEURS ADMISES, ET AUCUNE AUTRE — surtout pas le rouge de MARQUE.
   * Depuis le passage des documents en rouge et blanc, le rouge peint l'identité
   * de l'établissement sur CHAQUE page ; s'il peignait aussi un statut, plus rien
   * ne distinguerait un en-tête d'un avertissement.
   *   · NEUTRE_INFO  → virement exécuté (information, pas alerte) ;
   *   · OR           → ordre enregistré, pas encore exécuté (attention) ;
   *   · ROUGE_ALERTE → refus ou annulation (arrêt).
   * La couleur ne fait que DOUBLER ce que disent déjà `titre`, `bandeauTitre` et
   * `mention` : elle n'est jamais le seul indice du statut.
   */
  couleur: string;
}

/**
 * Identité du document pour un statut donné.
 *
 * Exportée : la route en a besoin pour nommer la notification d'édition avec le
 * MÊME intitulé que celui imprimé sur le PDF. Un statut inconnu (colonne élargie
 * un jour) retombe sur la formulation la plus prudente — jamais sur « avis de
 * virement », qui ne doit désigner qu'une opération réellement exécutée.
 */
export function identiteAvis(status: string): IdentiteAvis {
  if (status === "COMPLETED") {
    return {
      titre: "Avis de virement",
      mention: null,
      bandeauTitre: "Portée de ce document",
      bandeauTexte:
        "Ce document atteste que l'ordre de virement décrit ci-dessous a été exécuté et que le compte " +
        "du donneur d'ordre a été débité du montant indiqué. Il est délivré à la demande du titulaire. " +
        "Le crédit effectif du compte du bénéficiaire relève de son propre établissement.",
      couleur: NEUTRE_INFO,
    };
  }
  if (status === "REJECTED" || status === "CANCELLED") {
    return {
      titre: "Avis de non-exécution",
      mention: "VIREMENT NON EXECUTE",
      bandeauTitre: "Ce virement n'a PAS été exécuté",
      bandeauTexte:
        status === "REJECTED"
          ? "L'ordre décrit ci-dessous a été refusé. Aucun montant n'a été débité du compte du donneur " +
            "d'ordre et aucune somme n'a été transmise au bénéficiaire. Ce document ne vaut en aucun " +
            "cas justificatif de paiement."
          : "L'ordre décrit ci-dessous a été annulé avant son exécution. Aucun montant n'a été débité du " +
            "compte du donneur d'ordre et aucune somme n'a été transmise au bénéficiaire. Ce document " +
            "ne vaut en aucun cas justificatif de paiement.",
      couleur: ROUGE_ALERTE,
    };
  }
  // PENDING, BLOCKED, et tout statut inconnu : la formulation la plus prudente.
  return {
    titre: "Accusé de réception d'ordre de virement",
    mention: "ORDRE NON EXECUTE",
    bandeauTitre: "Ordre enregistré — non exécuté à ce jour",
    bandeauTexte:
      "Cet ordre a été enregistré mais n'a PAS encore été exécuté : il est soumis à la validation d'un " +
      "administrateur de l'établissement et reste susceptible d'être refusé. Aucun montant n'a été " +
      "débité à ce jour. Ce document accuse réception d'une demande ; il ne vaut PAS justificatif de " +
      "paiement et ne peut être présenté comme tel à un tiers.",
    couleur: OR,
  };
}

export interface DonneesAvisVirement {
  marque: MarqueBanque;
  /**
   * Le numéro client n'est PAS imprimé sur ce document, pour la même raison que
   * sur l'attestation d'IBAN : un avis de virement est fait pour être MONTRÉ À
   * UN TIERS (le bénéficiaire, un fournisseur, un organisme). Y imprimer
   * l'identifiant de connexion du titulaire le distribuerait à des gens qui
   * n'ont aucune raison de le connaître.
   */
  titulaire: TitulaireDocument;
  /** Référence « VIR-… », toujours produite par lib/identifiers.referenceVirement. */
  reference: string;
  virement: {
    kind: string;
    status: string;
    amount: Prisma.Decimal | string;
    currency: string;
    note: string | null;
    /** Message de l'administrateur (mise en attente, refus, annulation). */
    decisionNote: string | null;
    requestedAt: Date;
    completedAt: Date | null;
    decidedAt: Date | null;
    cancelledAt: Date | null;
  };
  /** Compte débité. accountNumber peut manquer : fromAccountId est nullable au schéma. */
  emetteur: {
    accountNumber: string | null;
    iban: string | null;
  };
  beneficiaire: {
    nom: string | null;
    iban: string | null;
    /** Virement interne : numéro du compte OpenBanking crédité. */
    accountNumber: string | null;
    banque: string | null;
  };
  /**
   * Solde du compte débité juste après l'opération, lu sur l'écriture de débit
   * du grand livre. LECTURE seule — aucune écriture n'est créée ni modifiée ici.
   * null tant que le virement n'a pas été exécuté : il n'y a alors rien à lire.
   */
  soldeApres?: Prisma.Decimal | string | null;
}

/** Libellé français du sens du virement. */
function typeVirement(kind: string): string {
  return kind === "INTERNAL" ? "Virement interne" : "Virement externe";
}

/**
 * Avis de virement / accusé d'ordre / avis de non-exécution — voir le pavé
 * ci-dessus pour la règle qui gouverne le choix entre les trois.
 *
 * Reprend à l'identique la séquence en six gestes des deux autres documents :
 * logoDuDocument → PDFDocument → filigrane → en-tête → corps → pied sur toutes
 * les pages → versBuffer.
 */
export async function genererAvisVirement(d: DonneesAvisVirement): Promise<Buffer> {
  const identite = identiteAvis(d.virement.status);
  const logo = await logoDuDocument(d.marque);
  const doc = new PDFDocument({ size: "A4", margin: 48, bufferPages: true });

  poserFiligrane(doc, logo, d.marque.nom);
  if (identite.mention) poserMentionDiagonale(doc, identite.mention, identite.couleur);
  poserEntete(doc, d.marque, logo, identite.titre);

  const largeur = doc.page.width - 96;
  const gauche = 62;
  const colonneD = 48 + largeur / 2 + 14;
  const largeurCol = largeur / 2 - 28;

  /** Saut de page avant de déborder sur le pied, filigrane et en-tête compris. */
  const assurerPlace = (hauteur: number) => {
    if (doc.y + hauteur <= doc.page.height - 96) return;
    doc.addPage();
    poserFiligrane(doc, logo, d.marque.nom);
    if (identite.mention) poserMentionDiagonale(doc, identite.mention, identite.couleur);
    poserEntete(doc, d.marque, logo, `${identite.titre} (suite)`);
  };

  /**
   * Champ « LIBELLÉ / valeur ». Redéclaré ici plutôt qu'emprunté à
   * genererAttestationIban, dont la closure `ligne` capture SA largeur et n'a
   * pas de sens hors de sa fonction. Renvoie l'ordonnée libre en dessous.
   */
  const champ = (
    x: number,
    y: number,
    largeurChamp: number,
    libelle: string,
    valeur: string,
    gras = false
  ): number => {
    doc.fontSize(8).fillColor(GRIS).font("Helvetica");
    doc.text(libelle, x, y, { width: largeurChamp, lineBreak: false });
    doc
      .fontSize(gras ? 13 : 10)
      .fillColor(ENCRE)
      .font(gras ? "Helvetica-Bold" : "Helvetica");
    const h = doc.heightOfString(valeur, { width: largeurChamp });
    doc.text(valeur, x, y + 11, { width: largeurChamp });
    return y + 11 + h + 10;
  };

  // ── Bandeau de portée : la première chose lue, avant tout chiffre ────
  // Il est posé EN HAUT et non en pied de page : un lecteur pressé regarde le
  // montant et la date, pas les petits caractères. Sur un ordre non exécuté,
  // l'avertissement doit précéder le montant, jamais le suivre.
  doc.fontSize(8).font("Helvetica");
  const hBandeau = doc.heightOfString(identite.bandeauTexte, { width: largeur - 28 }) + 34;
  const yBandeau = doc.y;
  doc.roundedRect(48, yBandeau, largeur, hBandeau, 6).fill(ROSE_PALE);
  doc
    .moveTo(49.5, yBandeau + 3)
    .lineTo(49.5, yBandeau + hBandeau - 3)
    .lineWidth(3)
    .strokeColor(identite.couleur)
    .stroke();
  doc
    .fontSize(9)
    .fillColor(ENCRE)
    .font("Helvetica-Bold")
    .text(identite.bandeauTitre, gauche, yBandeau + 10, { width: largeur - 28 });
  doc
    .fontSize(8)
    .fillColor(GRIS)
    .font("Helvetica")
    .text(identite.bandeauTexte, gauche, yBandeau + 24, { width: largeur - 28 });
  doc.y = yBandeau + hBandeau + 20;

  // ── Encadré « détail de l'opération » ───────────────────────────────
  const y0 = doc.y;
  doc.roundedRect(48, y0, largeur, 28, 8).fill(ROUGE_MARQUE);
  doc
    .fontSize(10)
    .fillColor(BLANC)
    .font("Helvetica-Bold")
    .text("DÉTAIL DE L'OPÉRATION", gauche, y0 + 9);

  let yG = y0 + 42;
  let yD = y0 + 42;
  yG = champ(gauche, yG, largeurCol, "RÉFÉRENCE DE L'OPÉRATION", d.reference, true);
  yD = champ(
    colonneD,
    yD,
    largeurCol,
    "MONTANT",
    euros(d.virement.amount, d.virement.currency),
    true
  );

  yG = champ(gauche, yG, largeurCol, "DATE DE L'ORDRE", dateHeureFr(d.virement.requestedAt));
  yD = champ(colonneD, yD, largeurCol, "NATURE", typeVirement(d.virement.kind));

  /* DATE D'EXÉCUTION : imprimée UNIQUEMENT quand le virement a réellement été
     exécuté. Sur un ordre en attente, écrire une date — fût-ce « — » — à côté
     de ce libellé inviterait à la lire comme une date de paiement. */
  if (d.virement.status === "COMPLETED" && d.virement.completedAt) {
    yG = champ(gauche, yG, largeurCol, "DATE D'EXÉCUTION", dateHeureFr(d.virement.completedAt));
  } else if (d.virement.status === "REJECTED" && d.virement.decidedAt) {
    yG = champ(gauche, yG, largeurCol, "DATE DU REFUS", dateHeureFr(d.virement.decidedAt));
  } else if (
    d.virement.status === "CANCELLED" &&
    (d.virement.cancelledAt || d.virement.decidedAt)
  ) {
    yG = champ(
      gauche,
      yG,
      largeurCol,
      "DATE DE L'ANNULATION",
      dateHeureFr(d.virement.cancelledAt ?? d.virement.decidedAt!)
    );
  }

  const etatLisible =
    d.virement.status === "COMPLETED"
      ? "Exécuté"
      : d.virement.status === "REJECTED"
        ? "Refusé — non exécuté"
        : d.virement.status === "CANCELLED"
          ? "Annulé — non exécuté"
          : d.virement.status === "BLOCKED"
            ? "En attente — mis en attente par la banque"
            : "En attente de validation — non exécuté";
  yD = champ(colonneD, yD, largeurCol, "ÉTAT DE L'ORDRE", etatLisible);

  if (d.virement.status === "COMPLETED" && d.soldeApres !== null && d.soldeApres !== undefined) {
    yD = champ(
      colonneD,
      yD,
      largeurCol,
      "SOLDE DU COMPTE APRÈS OPÉRATION",
      euros(d.soldeApres, d.virement.currency)
    );
  }

  const yFin = Math.max(yG, yD) + 4;
  doc
    .roundedRect(48, y0, largeur, yFin - y0, 8)
    .lineWidth(1)
    .strokeColor(ROUGE_MARQUE)
    .stroke();
  doc.y = yFin + 20;

  // ── Les deux parties ────────────────────────────────────────────────
  assurerPlace(150);
  const yP = doc.y;
  doc.fontSize(9).fillColor(ROUGE_MARQUE).font("Helvetica-Bold");
  doc.text("DONNEUR D'ORDRE", gauche, yP, { width: largeurCol });
  doc.text("BÉNÉFICIAIRE", colonneD, yP, { width: largeurCol });
  doc
    .moveTo(48, yP + 14)
    .lineTo(doc.page.width - 48, yP + 14)
    .lineWidth(0.5)
    .strokeColor(ROUGE_MARQUE)
    .stroke();

  let yPG = yP + 24;
  let yPD = yP + 24;
  yPG = champ(gauche, yPG, largeurCol, "TITULAIRE", d.titulaire.nom);
  if (d.emetteur.accountNumber) {
    yPG = champ(gauche, yPG, largeurCol, "COMPTE DÉBITÉ", d.emetteur.accountNumber);
  }
  if (d.emetteur.iban) {
    yPG = champ(gauche, yPG, largeurCol, "IBAN", formatIban(d.emetteur.iban));
  }

  yPD = champ(colonneD, yPD, largeurCol, "NOM", d.beneficiaire.nom || "Non renseigné");
  if (d.beneficiaire.iban) {
    yPD = champ(colonneD, yPD, largeurCol, "IBAN", formatIban(d.beneficiaire.iban));
  }
  if (d.beneficiaire.accountNumber) {
    yPD = champ(colonneD, yPD, largeurCol, "COMPTE DESTINATAIRE", d.beneficiaire.accountNumber);
  }
  if (d.beneficiaire.banque) {
    yPD = champ(colonneD, yPD, largeurCol, "ÉTABLISSEMENT", d.beneficiaire.banque);
  }

  doc.y = Math.max(yPG, yPD) + 8;

  // ── Motif du client ─────────────────────────────────────────────────
  if (d.virement.note) {
    assurerPlace(60);
    doc.y = champ(
      gauche,
      doc.y,
      largeur - 28,
      "MOTIF INDIQUÉ PAR LE DONNEUR D'ORDRE",
      d.virement.note
    );
  }

  // ── Message de la banque (refus, annulation, mise en attente) ────────
  if (d.virement.decisionNote) {
    doc.fontSize(8).font("Helvetica");
    const hNote = doc.heightOfString(d.virement.decisionNote, { width: largeur - 28 }) + 34;
    assurerPlace(hNote + 12);
    const yNote = doc.y;
    doc.roundedRect(48, yNote, largeur, hNote, 6).fill(ROSE_PALE);
    doc
      .moveTo(49.5, yNote + 3)
      .lineTo(49.5, yNote + hNote - 3)
      .lineWidth(3)
      .strokeColor(identite.couleur)
      .stroke();
    const enTeteNote =
      d.virement.status === "REJECTED"
        ? "Motif du refus communiqué par l'établissement"
        : d.virement.status === "CANCELLED"
          ? "Motif de l'annulation communiqué par l'établissement"
          : "Message de l'établissement";
    doc
      .fontSize(9)
      .fillColor(ENCRE)
      .font("Helvetica-Bold")
      .text(enTeteNote, gauche, yNote + 10, { width: largeur - 28 });
    doc
      .fontSize(8)
      .fillColor(GRIS)
      .font("Helvetica")
      .text(d.virement.decisionNote, gauche, yNote + 24, { width: largeur - 28 });
    doc.y = yNote + hNote + 16;
  }

  // ── Date de délivrance ──────────────────────────────────────────────
  assurerPlace(30);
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
