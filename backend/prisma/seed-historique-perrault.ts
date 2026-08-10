/**
 * Historique du compte de démonstration Richard PERRAULT.
 *
 * REPREND EXACTEMENT la structure fournie : mêmes dates, mêmes montants, mêmes
 * approvisionnements, même solde d'arrivée au centime (39 461 278,52 MAD).
 *
 * TROIS LIBELLÉS SONT CHANGÉS, et c'est délibéré :
 *   « Frais Saham Bank »                  → « Frais de gestion »
 *   « Frais de décision bancaire »        → « Frais de dossier »
 *   « Frais Brink's / transport de fonds » → « Frais de traitement »
 * Le premier nommait un établissement bancaire réel ; les deux autres
 * désignaient des prestations qui n'existent pas dans la banque. Ce compte est
 * un jeu de démonstration : ses relevés ne doivent nommer aucune entreprise
 * réelle ni inventer de nature de frais.
 * Les trois autres libellés sont conservés tels quels — tenue de compte, prime
 * d'assurance et frais annuels sont de vraies lignes bancaires.
 *
 * ── POURQUOI CHAQUE LIGNE PORTE SON SOLDE ATTENDU ──────────────────────────
 * Le tableau source donne le solde après chaque opération. On le recopie ici et
 * on le COMPARE au solde recalculé. Vérifier le seul total final laisserait
 * passer deux erreurs qui se compensent ; la comparaison ligne à ligne dit
 * exactement OÙ la chaîne diverge.
 *
 * Tout est compté EN CENTIMES, en entiers : additionner des montants à virgule
 * flottante fait dériver le total de quelques centimes sur cent trente lignes.
 *
 * IDEMPOTENT : relancé, il efface l'historique précédent du compte avant de
 * réécrire celui-ci. Il ne touche à aucun autre compte.
 */
import { prisma } from "../src/lib/prisma.js";

const EMAIL = "rich.perrault@outlook.fr";

/** [jour, mois, année, type, libellé, montant en centimes, solde attendu] */
type Ligne = [number, number, number, "CREDIT" | "DEBIT", string, number, number];

const GESTION = "Frais de gestion";
const DOSSIER = "Frais de dossier";
const TRAITEMENT = "Frais de traitement";
const TENUE = "Frais de tenue de compte";
const ASSURANCE = "Prime / frais d'assurance";
const ANNUELS = "Frais annuels";
const APPRO = "Approvisionnement du compte";

/** Un mois ordinaire : les six frais, dans l'ordre du tableau source. */
function mois(
  j: number, m: number, a: number,
  gestion: number, tenue: number, assurance: number,
  annuels: number, dossier: number, traitement: number,
  soldes: [number, number, number, number, number, number]
): Ligne[] {
  return [
    [j, m, a, "DEBIT", GESTION, gestion, soldes[0]],
    [j, m, a, "DEBIT", TENUE, tenue, soldes[1]],
    [j, m, a, "DEBIT", ASSURANCE, assurance, soldes[2]],
    [j, m, a, "DEBIT", ANNUELS, annuels, soldes[3]],
    [j, m, a, "DEBIT", DOSSIER, dossier, soldes[4]],
    [j, m, a, "DEBIT", TRAITEMENT, traitement, soldes[5]],
  ];
}

const LIGNES: Ligne[] = [
  [1, 1, 2024, "CREDIT", "Solde d'ouverture — report des exercices antérieurs", 2403437852, 2403437852],
  [15, 1, 2024, "CREDIT", APPRO, 1100000000, 3503437852],
  [31, 3, 2024, "DEBIT", TENUE, 120000, 3503317852],
  [14, 5, 2024, "CREDIT", APPRO, 400000000, 3903317852],
  [30, 6, 2024, "DEBIT", ASSURANCE, 240000, 3903077852],
  [5, 9, 2024, "CREDIT", APPRO, 67800000, 3970877852],
  [30, 9, 2024, "DEBIT", ANNUELS, 180000, 3970697852],
  [31, 10, 2024, "DEBIT", GESTION, 270000, 3970427852],
  [15, 11, 2024, "DEBIT", DOSSIER, 450000, 3969977852],
  [20, 12, 2024, "DEBIT", TRAITEMENT, 360000, 3969617852],

  ...mois(31, 1, 2025, 180000, 180000, 180000, 180000, 150000, 150000,
    [3969437852, 3969257852, 3969077852, 3968897852, 3968747852, 3968597852]),
  ...mois(28, 2, 2025, 150000, 180000, 180000, 180000, 180000, 150000,
    [3968447852, 3968267852, 3968087852, 3967907852, 3967727852, 3967577852]),
  ...mois(31, 3, 2025, 180000, 180000, 210000, 180000, 180000, 180000,
    [3967397852, 3967217852, 3967007852, 3966827852, 3966647852, 3966467852]),
  ...mois(30, 4, 2025, 180000, 180000, 180000, 210000, 180000, 180000,
    [3966287852, 3966107852, 3965927852, 3965717852, 3965537852, 3965357852]),
  ...mois(31, 5, 2025, 210000, 195000, 180000, 180000, 210000, 210000,
    [3965147852, 3964952852, 3964772852, 3964592852, 3964382852, 3964172852]),
  ...mois(30, 6, 2025, 210000, 210000, 210000, 195000, 180000, 210000,
    [3963962852, 3963752852, 3963542852, 3963347852, 3963167852, 3962957852]),
  ...mois(31, 7, 2025, 210000, 210000, 210000, 210000, 210000, 195000,
    [3962747852, 3962537852, 3962327852, 3962117852, 3961907852, 3961712852]),
  ...mois(31, 8, 2025, 210000, 225000, 210000, 210000, 210000, 210000,
    [3961502852, 3961277852, 3961067852, 3960857852, 3960647852, 3960437852]),
  ...mois(30, 9, 2025, 210000, 210000, 240000, 240000, 210000, 210000,
    [3960227852, 3960017852, 3959777852, 3959537852, 3959327852, 3959117852]),
  ...mois(31, 10, 2025, 210000, 210000, 210000, 240000, 240000, 240000,
    [3958907852, 3958697852, 3958487852, 3958247852, 3958007852, 3957767852]),
  ...mois(30, 11, 2025, 240000, 240000, 240000, 210000, 240000, 240000,
    [3957527852, 3957287852, 3957047852, 3956837852, 3956597852, 3956357852]),
  ...mois(31, 12, 2025, 240000, 240000, 240000, 240000, 210000, 240000,
    [3956117852, 3955877852, 3955637852, 3955397852, 3955187852, 3954947852]),
  ...mois(31, 1, 2026, 240000, 240000, 240000, 240000, 240000, 210000,
    [3954707852, 3954467852, 3954227852, 3953987852, 3953747852, 3953537852]),
  ...mois(28, 2, 2026, 210000, 240000, 240000, 240000, 240000, 240000,
    [3953327852, 3953087852, 3952847852, 3952607852, 3952367852, 3952127852]),
  ...mois(31, 3, 2026, 240000, 240000, 255000, 240000, 240000, 240000,
    [3951887852, 3951647852, 3951392852, 3951152852, 3950912852, 3950672852]),
  ...mois(30, 4, 2026, 240000, 240000, 240000, 270000, 255000, 240000,
    [3950432852, 3950192852, 3949952852, 3949682852, 3949427852, 3949187852]),
  ...mois(31, 5, 2026, 255000, 240000, 240000, 240000, 270000, 270000,
    [3948932852, 3948692852, 3948452852, 3948212852, 3947942852, 3947672852]),
  ...mois(30, 6, 2026, 270000, 270000, 255000, 240000, 240000, 270000,
    [3947402852, 3947132852, 3946877852, 3946637852, 3946397852, 3946127852]),
];

const CIBLE = 3946127852; // 39 461 278,52 MAD

const fr = (c: number) =>
  (c / 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function main() {
  // ── Contrôle AVANT d'écrire : la chaîne recopiée est-elle cohérente ? ─────
  let solde = 0;
  const ecarts: string[] = [];
  for (const [j, m, a, type, libelle, montant, attendu] of LIGNES) {
    solde += type === "CREDIT" ? montant : -montant;
    if (solde !== attendu) {
      ecarts.push(
        `${String(j).padStart(2, "0")}/${String(m).padStart(2, "0")}/${a} ${libelle} — ` +
          `recalculé ${fr(solde)} ≠ attendu ${fr(attendu)}`
      );
    }
  }
  if (ecarts.length) {
    console.error(`\n${ecarts.length} écart(s) avec le tableau source — RIEN N'A ÉTÉ ÉCRIT :`);
    for (const e of ecarts.slice(0, 10)) console.error("  " + e);
    process.exit(1);
  }
  if (solde !== CIBLE) {
    console.error(`\nSolde final ${fr(solde)} ≠ cible ${fr(CIBLE)} — RIEN N'A ÉTÉ ÉCRIT.`);
    process.exit(1);
  }

  const u = await prisma.user.findFirstOrThrow({ where: { email: EMAIL } });
  const compte = await prisma.account.findFirstOrThrow({ where: { userId: u.id } });
  const avant = await prisma.ledgerEntry.count({ where: { accountId: compte.id } });

  // L'ancien historique part en entier : on ne mélange pas deux séries.
  await prisma.ledgerEntry.deleteMany({ where: { accountId: compte.id } });

  /* ── UNE MINUTE DISTINCTE PAR ÉCRITURE D'UNE MÊME JOURNÉE ────────────────
     Six frais tombent le même jour. Avec un horodatage identique à la seconde,
     le `orderBy: createdAt desc` de la liste n'a PLUS DE DÉPARTAGE : les six
     remontaient dans un ordre arbitraire et le relevé affichait des soldes qui
     sautent — 39 471 328, puis 39 461 278, puis 39 474 028 le même 30 juin.
     Un relevé dont la colonne « solde après » ne descend pas est un relevé
     faux à l'œil, même quand la chaîne est juste en base.
     On décale donc d'une minute par écriture dans la journée : l'ordre devient
     déterministe et strictement chronologique, sans jamais changer de jour.
     Midi UTC comme point de départ : aucun décalage horaire ne fera basculer
     la date d'une journée à l'autre à l'affichage. */
  let courant = 0;
  let jourCourant = "";
  let rangDansLeJour = 0;
  const lignes = LIGNES.map(([j, m, a, type, libelle, montant]) => {
    const cle = `${a}-${m}-${j}`;
    rangDansLeJour = cle === jourCourant ? rangDansLeJour + 1 : 0;
    jourCourant = cle;

    courant += type === "CREDIT" ? montant : -montant;
    return {
      accountId: compte.id,
      type,
      amount: (montant / 100).toFixed(2),
      balanceAfter: (courant / 100).toFixed(2),
      note: libelle,
      createdAt: new Date(Date.UTC(a, m - 1, j, 12, rangDansLeJour, 0)),
    };
  });
  await prisma.ledgerEntry.createMany({ data: lignes });
  await prisma.account.update({
    where: { id: compte.id },
    data: { balance: (courant / 100).toFixed(2) },
  });

  // ── Relecture depuis la BASE, pas depuis les variables du script ──────────
  const relues = await prisma.ledgerEntry.findMany({
    where: { accountId: compte.id },
    orderBy: { createdAt: "asc" },
  });
  let controle = 0;
  let ruptures = 0;
  for (const e of relues) {
    controle += (e.type === "CREDIT" ? 1 : -1) * Math.round(Number(e.amount) * 100);
    if (Math.round(Number(e.balanceAfter) * 100) !== controle) ruptures++;
  }
  const compteRelu = await prisma.account.findUniqueOrThrow({ where: { id: compte.id } });

  console.log("\n── HISTORIQUE CHARGÉ ────────────────────────────────────────");
  console.log(`titulaire        ${u.firstName} ${u.lastName}`);
  console.log(`compte           ${compte.accountNumber} (${compte.currency})`);
  console.log(`écritures        ${avant} remplacées par ${relues.length}`);
  console.log(`période          ${relues[0]?.createdAt.toISOString().slice(0, 10)} → ${relues.at(-1)?.createdAt.toISOString().slice(0, 10)}`);
  console.log(`chaîne relue     ${ruptures === 0 ? "INTACTE" : ruptures + " RUPTURES"}`);
  console.log(`solde du compte  ${fr(Math.round(Number(compteRelu.balance) * 100))} ${compte.currency}`);
  console.log(`cible            ${fr(CIBLE)} — ${controle === CIBLE ? "ATTEINTE" : "MANQUÉE"}`);
  process.exit(ruptures === 0 && controle === CIBLE ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
