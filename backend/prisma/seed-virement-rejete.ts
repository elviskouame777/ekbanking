/**
 * Un VIREMENT REJETÉ sur le compte de démonstration.
 *
 * ── POURQUOI CE N'EST PAS UNE ÉCRITURE DU GRAND LIVRE ──────────────────────
 * Un virement rejeté NE DÉBITE PAS : c'est ce que « rejeté » veut dire, l'argent
 * n'a jamais quitté le compte. Le porter en écriture comptable ferait descendre
 * le solde tout en affichant « non débité » — un relevé faux sur sa propre face.
 *
 * L'application modélise déjà cela correctement : `Transfer` porte son propre
 * statut et l'argent ne bouge qu'à l'exécution (lib/ledger.ts, appelé seulement
 * au passage à COMPLETED). Une demande refusée reste donc une LIGNE DE
 * VIREMENT, visible dans « Mes virements », et le grand livre n'en sait rien.
 *
 * Conséquence vérifiée plus bas : le solde et le nombre d'écritures sont
 * IDENTIQUES avant et après ce script. S'ils bougeaient, ce serait un défaut.
 *
 * ── LE BÉNÉFICIAIRE ────────────────────────────────────────────────────────
 * Volontairement générique. Ce compte est un jeu de démonstration : un relevé
 * qu'il produit ne doit nommer aucune personne réelle, pas plus qu'il ne nomme
 * d'entreprise réelle dans ses libellés de frais.
 *
 * IDEMPOTENT : relancé, il remplace le virement précédent portant la même
 * référence au lieu d'en empiler un second.
 */
import { prisma } from "../src/lib/prisma.js";

const EMAIL = "rich.perrault@outlook.fr";
const REFERENCE = "Virement externe — demande refusée";
const MONTANT = "15600.00";
const LE = new Date(Date.UTC(2026, 6, 11, 12, 0, 0)); // 11 juillet 2026

async function main() {
  const u = await prisma.user.findFirstOrThrow({ where: { email: EMAIL } });
  const compte = await prisma.account.findFirstOrThrow({ where: { userId: u.id } });

  const soldeAvant = compte.balance.toString();
  const ecrituresAvant = await prisma.ledgerEntry.count({ where: { accountId: compte.id } });

  await prisma.transfer.deleteMany({ where: { fromAccountId: compte.id, note: REFERENCE } });

  const v = await prisma.transfer.create({
    data: {
      kind: "EXTERNAL",
      fromAccountId: compte.id,
      beneficiaryName: "Bénéficiaire externe",
      beneficiaryBankName: "Banque du bénéficiaire",
      amount: MONTANT,
      currency: compte.currency,
      note: REFERENCE,
      status: "REJECTED",
      requestedAt: LE,
      decidedAt: LE,
      /* Ce que le titulaire lit quand il ouvre le virement. Un refus muet
         l'enverrait vers son conseiller pour rien. */
      decisionNote:
        "Demande refusée : les coordonnées du bénéficiaire n'ont pas pu être vérifiées. " +
        "Aucun montant n'a été débité de votre compte.",
      /* Le compteur d'avancement ne dépasse pas l'étape où le refus est tombé :
         un virement refusé n'a pas parcouru le chemin d'un virement exécuté. */
      progress: 25,
    },
  });

  // ── Le grand livre n'a PAS bougé : c'est tout l'enjeu de ce script ────────
  const compteApres = await prisma.account.findUniqueOrThrow({ where: { id: compte.id } });
  const ecrituresApres = await prisma.ledgerEntry.count({ where: { accountId: compte.id } });
  const intact = compteApres.balance.toString() === soldeAvant && ecrituresApres === ecrituresAvant;

  const fr = (v: unknown) =>
    Number(v).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  console.log("\n── VIREMENT REJETÉ POSÉ ─────────────────────────────────────");
  console.log(`date            ${LE.toISOString().slice(0, 10)}`);
  console.log(`montant         ${fr(MONTANT)} ${compte.currency}`);
  console.log(`bénéficiaire    ${v.beneficiaryName}`);
  console.log(`statut          ${v.status}`);
  console.log("");
  console.log(`écritures       ${ecrituresAvant} → ${ecrituresApres}`);
  console.log(`solde           ${fr(soldeAvant)} → ${fr(compteApres.balance)} ${compte.currency}`);
  console.log(`grand livre     ${intact ? "INTACT — aucun débit, comme il se doit" : "MODIFIÉ — DÉFAUT"}`);
  process.exit(intact ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
