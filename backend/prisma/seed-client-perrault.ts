/**
 * Dossier client PERRAULT Richard : titulaire, compte en DIRHAM MAROCAIN,
 * dix-huit mois d'historique et carte rattachée.
 *
 * IDEMPOTENT : relancé, il efface le dossier précédent avant de le recréer.
 * DÉTERMINISTE : même graine, même historique — un relevé qui changerait à
 * chaque exécution serait invérifiable.
 *
 * ── LA CHAÎNE DES SOLDES ────────────────────────────────────────────────────
 * Chaque écriture porte `balanceAfter`, le solde APRÈS elle. C'est cette
 * colonne qu'affiche le relevé et c'est elle qui trahit une altération de
 * l'historique. Elle se calcule en une seule passe, dans l'ordre chronologique.
 *
 * Tout est compté EN CENTIMES, en entiers : additionner des montants à virgule
 * flottante fait dériver le total de quelques centimes sur deux cents écritures,
 * et le solde final ne tomberait pas juste.
 *
 * ── DEVISE ──────────────────────────────────────────────────────────────────
 * Le compte est tenu en MAD. Les 3 671 688,00 EUR demandés sont la CONTRE-VALEUR
 * de ce solde, pas le solde lui-même : le montant en dirhams est calculé pour
 * que la conversion au taux enregistré tombe exactement sur cette somme.
 * Aucune écriture n'est convertie — convertir un grand livre rétroactivement
 * reviendrait à réécrire des montants déjà constatés.
 */
import { prisma } from "../src/lib/prisma.js";
import { hashPassword } from "../src/lib/auth.js";
import { encryptSecret } from "../src/lib/crypto.js";
import {
  generateAccountNumber,
  generateCustomerNumber,
  generateCardNumber,
  generateCvv,
} from "../src/lib/identifiers.js";
import { normalizeIban, isValidIban, formatIban } from "../src/lib/iban.js";

const EMAIL = "rich.perrault@outlook.fr";
const MOT_DE_PASSE = "Perrault2026!";
const IBAN = normalizeIban("MA74 6559 1954 5146 634 6831 121 44");

/** Taux SAISI À LA MAIN, sans lien avec un marché : 1 EUR = 10,85 MAD.
 *  Il sert uniquement à l'affichage de la contre-valeur, et l'administration
 *  peut le changer — le solde en dirhams, lui, ne bouge pas. */
const TAUX_EUR_MAD = 10.85;
const CIBLE_EUR_CENTIMES = 367168800; // 3 671 688,00 EUR
const SOLDE_CIBLE = Math.round(CIBLE_EUR_CENTIMES * TAUX_EUR_MAD); // en centimes de MAD
const DATE_ARRETE = new Date("2026-07-13T23:59:59.000Z");

let graine = 20260713;
function alea(): number {
  graine = (graine * 1103515245 + 12345) % 2147483648;
  return graine / 2147483648;
}
const entre = (min: number, max: number) => Math.round(min + alea() * (max - min));
const piocher = <T,>(l: T[]): T => l[Math.floor(alea() * l.length)]!;

type Mouvement = { date: Date; type: "CREDIT" | "DEBIT"; centimes: number; note: string };
const mouvements: Mouvement[] = [];
const ajouter = (date: Date, type: "CREDIT" | "DEBIT", centimes: number, note: string) =>
  mouvements.push({ date, type, centimes, note });

const jour = (a: number, m: number, j: number, h = 10) => new Date(Date.UTC(a, m - 1, j, h, 0, 0));

const COMMERCANTS = [
  "Marjane", "Acima", "Afriquia", "Maroc Telecom", "BIM Maroc", "Kitea",
  "Pharmacie Al Amal", "Royal Air Maroc", "Décathlon Maroc", "Jumia",
  "Café de la Poste", "Label'Vie", "ONCF", "Restaurant Dar Naji",
];

// ── Ouverture ────────────────────────────────────────────────────────────────
ajouter(jour(2025, 1, 6), "CREDIT", 27125000, "Virement d'ouverture — apport initial");

// ── Dix-huit mois de vie du compte : février 2025 → juillet 2026 ─────────────
const mois: Array<[number, number]> = [];
for (let a = 2025, m = 2; ; m++) {
  if (m > 12) { m = 1; a++; }
  mois.push([a, m]);
  if (a === 2026 && m === 7) break;
}

for (const [a, m] of mois) {
  // Frais de tenue de compte : le 5 de chaque mois, montant fixe (30,00 MAD).
  ajouter(jour(a, m, 5, 6), "DEBIT", 3000, "Frais de tenue de compte");

  ajouter(jour(a, m, 27, 8), "CREDIT", entre(4350000, 4780000), "Virement reçu — Rémunération mensuelle");

  ajouter(jour(a, m, 8), "DEBIT", entre(1150000, 1280000), "Prélèvement — Loyer");
  ajouter(jour(a, m, 12), "DEBIT", entre(38000, 52000), "Prélèvement — Assurance habitation");
  ajouter(jour(a, m, 15), "DEBIT", entre(32000, 45000), "Prélèvement — Maroc Telecom");
  ajouter(jour(a, m, 18), "DEBIT", entre(95000, 165000), "Prélèvement — Eau et électricité");
  ajouter(jour(a, m, 15, 7), "DEBIT", entre(780000, 940000), "Prélèvement — Impôt sur le revenu");

  const nb = entre(5, 9);
  for (let i = 0; i < nb; i++) {
    ajouter(jour(a, m, entre(2, 27), entre(9, 20)), "DEBIT", entre(9000, 250000),
      `Paiement par carte — ${piocher(COMMERCANTS)}`);
  }

  ajouter(jour(a, m, entre(6, 25), 14), "DEBIT", entre(50, 300) * 1000, "Retrait distributeur");
}

// ── Mouvements exceptionnels ─────────────────────────────────────────────────
ajouter(jour(2025, 4, 22), "DEBIT", 15732500, "Virement émis — Acompte véhicule");
ajouter(jour(2025, 11, 14), "DEBIT", 96565000, "Virement émis — Acquisition immobilière, séquestre notaire");
ajouter(jour(2026, 2, 3), "CREDIT", 13562500, "Virement reçu — Remboursement d'assurance");
ajouter(jour(2026, 5, 19), "DEBIT", 25389000, "Virement émis — Travaux de rénovation");
ajouter(jour(2026, 6, 30), "DEBIT", 1692600, "Frais — Ordre de virement international");

/* ARRÊTÉ AU 13 JUILLET 2026. La boucle produit un mois de juillet entier —
   salaire le 27, impôt et prélèvements le 15 et le 18. Ces écritures sont
   postérieures à la date d'arrêté : les laisser ferait atteindre le solde
   demandé deux semaines trop tard, et le relevé afficherait autre chose au
   13 juillet. On les retire AVANT de calculer le mouvement d'équilibre. */
for (let i = mouvements.length - 1; i >= 0; i--) {
  if (mouvements[i]!.date > DATE_ARRETE) mouvements.splice(i, 1);
}

/* Le mouvement d'équilibre : la cession qui explique le niveau du compte. Son
   montant est CALCULÉ pour que le solde tombe exactement sur la cible. */
const sommeSansCession = mouvements.reduce(
  (t, mv) => t + (mv.type === "CREDIT" ? mv.centimes : -mv.centimes), 0
);
const cession = SOLDE_CIBLE - sommeSansCession;
ajouter(jour(2025, 9, 15, 11), "CREDIT", cession, "Virement reçu — Cession de parts sociales");

async function main() {
  if (!isValidIban(IBAN)) throw new Error(`IBAN invalide : ${IBAN}`);
  if (cession <= 0) throw new Error("Le mouvement d'équilibre est négatif : revoir les montants.");

  // ── Nettoyage d'un passage précédent (ancienne et nouvelle adresse) ───────
  const anciens = await prisma.user.findMany({
    where: { email: { in: [EMAIL, "richard.perrault@example.com"] } },
    include: { accounts: true },
  });
  for (const ancien of anciens) {
    const ids = ancien.accounts.map((c) => c.id);
    await prisma.ledgerEntry.deleteMany({ where: { accountId: { in: ids } } });
    await prisma.card.deleteMany({ where: { accountId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { userId: ancien.id } });
    await prisma.beneficiary.deleteMany({ where: { userId: ancien.id } });
    await prisma.account.deleteMany({ where: { id: { in: ids } } });
    await prisma.user.delete({ where: { id: ancien.id } });
    console.log(`Dossier précédent effacé (${ancien.email}).`);
  }

  /* Le taux vit dans les réglages de la banque, pas dans ce script : c'est lui
     que le serveur relira pour afficher la contre-valeur, et l'administration
     doit pouvoir le corriger sans rejouer une migration. */
  const reglages = await prisma.siteSetting.findUniqueOrThrow({ where: { id: "singleton" } });
  const taux = { ...(JSON.parse(reglages.fxRates || "{}") as Record<string, string>), MAD: String(TAUX_EUR_MAD) };
  await prisma.siteSetting.update({ where: { id: "singleton" }, data: { fxRates: JSON.stringify(taux) } });

  const titulaire = await prisma.user.create({
    data: {
      email: EMAIL,
      passwordHash: await hashPassword(MOT_DE_PASSE),
      customerNumber: await generateCustomerNumber(),
      firstName: "Richard",
      lastName: "PERRAULT",
      birthDate: new Date(Date.UTC(1985, 7, 4, 12)), // 4 août 1985
      birthPlace: "Lens",
      nationality: "Française",
      idDocumentNumber: "181062300438",
      status: "ACTIVE",
      emailVerifiedAt: jour(2025, 1, 6, 9),
      createdAt: jour(2025, 1, 6, 9),
      decidedAt: jour(2025, 1, 6, 9),
    },
  });

  const compte = await prisma.account.create({
    data: {
      userId: titulaire.id,
      accountNumber: await generateAccountNumber(),
      iban: IBAN,
      type: "CHECKING",
      currency: "MAD",
      balance: "0",
      status: "ACTIVE",
      createdAt: jour(2025, 1, 6, 9),
    },
  });

  // ── Le grand livre, dans l'ordre chronologique ────────────────────────────
  mouvements.sort((a, b) => a.date.getTime() - b.date.getTime());
  let solde = 0;
  const lignes = mouvements.map((mv) => {
    solde += mv.type === "CREDIT" ? mv.centimes : -mv.centimes;
    return {
      accountId: compte.id,
      type: mv.type as "CREDIT" | "DEBIT",
      amount: (mv.centimes / 100).toFixed(2),
      balanceAfter: (solde / 100).toFixed(2),
      note: mv.note,
      createdAt: mv.date,
    };
  });
  await prisma.ledgerEntry.createMany({ data: lignes });
  await prisma.account.update({ where: { id: compte.id }, data: { balance: (solde / 100).toFixed(2) } });

  // ── La carte ──────────────────────────────────────────────────────────────
  const pan = generateCardNumber();
  const cvv = generateCvv();
  await prisma.card.create({
    data: {
      accountId: compte.id,
      last4: pan.slice(-4),
      panEncrypted: encryptSecret(pan),
      cvvEncrypted: encryptSecret(cvv),
      holderName: "RICHARD PERRAULT",
      expiryMonth: 9,
      expiryYear: 2029,
      status: "ACTIVE",
      requestedAt: jour(2025, 1, 8, 9),
      decidedAt: jour(2025, 1, 9, 11),
    },
  });

  await prisma.notification.createMany({
    data: [
      { userId: titulaire.id, type: "ACCOUNT_CREATED", title: "Votre compte est ouvert",
        body: `Votre compte ${compte.accountNumber} est actif. IBAN : ${formatIban(IBAN)}.`,
        href: "/app/dashboard.html", createdAt: jour(2025, 1, 6, 9) },
      { userId: titulaire.id, type: "CARD_STATUS", title: "Votre carte est active",
        body: `La carte se terminant par ${pan.slice(-4)} est rattachée à votre compte.`,
        href: "/app/cards.html", createdAt: jour(2025, 1, 9, 11) },
    ],
  });

  const derniere = await prisma.ledgerEntry.findFirst({
    where: { accountId: compte.id }, orderBy: { createdAt: "desc" },
  });
  const euros = solde / 100 / TAUX_EUR_MAD;
  const fr = (n: number) => n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  console.log("\n── DOSSIER CRÉÉ ─────────────────────────────────────────────");
  console.log(`Titulaire        PERRAULT Richard, né le 04/08/1985 à Lens, française`);
  console.log(`Pièce d'identité ${titulaire.idDocumentNumber}`);
  console.log(`Adresse email    ${titulaire.email}`);
  console.log(`Numéro client    ${titulaire.customerNumber}   (identifiant de connexion)`);
  console.log(`Mot de passe     ${MOT_DE_PASSE}`);
  console.log(`Compte           ${compte.accountNumber}   devise ${compte.currency}`);
  console.log(`IBAN             ${formatIban(IBAN)}`);
  console.log(`Carte            ${pan.replace(/(.{4})/g, "$1 ").trim()}   CVV ${cvv}   09/29`);
  console.log(`Écritures        ${lignes.length}`);
  console.log(`Dernière au      ${derniere?.createdAt.toISOString().slice(0, 10)}`);
  console.log(`SOLDE            ${fr(solde / 100)} MAD`);
  console.log(`Contre-valeur    ${fr(euros)} EUR   (1 EUR = ${TAUX_EUR_MAD} MAD)`);
  console.log(`Cible EUR        ${Math.round(euros * 100) === CIBLE_EUR_CENTIMES ? "ATTEINTE" : "MANQUÉE"}`);
  process.exit(Math.round(euros * 100) === CIBLE_EUR_CENTIMES ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
