/**
 * Pose ou met à jour un TAUX DE CHANGE d'affichage.
 *
 *   npx tsx prisma/seed-taux.ts MAD 10.7474
 *   npx tsx prisma/seed-taux.ts MAD          (affiche le taux en place, n'écrit rien)
 *   npx tsx prisma/seed-taux.ts              (affiche toute la table)
 *
 * Le taux se lit « 1 <devise de la banque> = <taux> <devise du compte> » et ne
 * sert QU'À L'AFFICHAGE : il ne convertit aucune écriture, aucun solde. Un
 * compte reste tenu dans sa devise. Voir backend/src/lib/fx.ts.
 *
 * POURQUOI CE SCRIPT EXISTE. Le taux vit dans SiteSetting.fxRates, une donnée
 * de base — donc PROPRE À CHAQUE DÉPLOIEMENT : le poser en local ne le pose pas
 * en production. Et il n'est éditable ni depuis l'écran « Site web » ni par la
 * route de réglages. Sans ce script, la seule voie serait un UPDATE à la main.
 */
import { prisma } from "../src/lib/prisma.js";

const [deviseBrute, tauxBrut] = process.argv.slice(2);

function lire(brut: string | null): Record<string, string> {
  if (!brut) return {};
  try {
    return JSON.parse(brut) as Record<string, string>;
  } catch {
    console.warn("⚠️  fxRates illisible en base : il sera remplacé par une table neuve.");
    return {};
  }
}

async function main() {
  const s = await prisma.siteSetting.findUniqueOrThrow({ where: { id: "singleton" } });
  const table = lire(s.fxRates);

  // Sans argument : on montre, on ne touche à rien.
  if (!deviseBrute) {
    console.log(`devise de la banque : ${s.defaultCurrency}`);
    const entrees = Object.entries(table);
    if (!entrees.length) console.log("aucun taux enregistré.");
    for (const [d, t] of entrees) console.log(`  1 ${s.defaultCurrency} = ${t} ${d}`);
    return;
  }

  const devise = deviseBrute.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(devise)) {
    throw new Error(`Devise attendue sur 3 lettres (ex. MAD), reçu : « ${deviseBrute} »`);
  }
  if (devise === s.defaultCurrency.toUpperCase()) {
    throw new Error(
      `${devise} est la devise de la banque : il n'y a rien à convertir. ` +
        "Aucune contre-valeur n'est affichée pour un compte tenu dans cette devise."
    );
  }

  if (!tauxBrut) {
    console.log(table[devise] ? `1 ${s.defaultCurrency} = ${table[devise]} ${devise}` : `aucun taux pour ${devise}.`);
    return;
  }

  // Un taux nul ou négatif produirait une division absurde ; un taux non
  // numérique serait silencieusement ignoré par lib/fx.ts, donc sans effet
  // visible — et l'on chercherait longtemps pourquoi rien ne s'affiche.
  const taux = Number(tauxBrut);
  if (!Number.isFinite(taux) || taux <= 0) {
    throw new Error(`Taux invalide : « ${tauxBrut} ». Attendu un nombre strictement positif, ex. 10.7474`);
  }

  const avant = table[devise];
  table[devise] = tauxBrut.trim();
  await prisma.siteSetting.update({
    where: { id: "singleton" },
    data: { fxRates: JSON.stringify(table) },
  });

  console.log(`${avant ? `1 ${s.defaultCurrency} = ${avant} ${devise}  →  ` : ""}1 ${s.defaultCurrency} = ${tauxBrut} ${devise}`);

  // Ce que l'écran affichera vraiment, pour les comptes concernés.
  const comptes = await prisma.account.findMany({
    where: { currency: devise },
    select: { accountNumber: true, balance: true },
  });
  if (!comptes.length) {
    console.log(`(aucun compte en ${devise} : le taux est posé, il servira dès qu'il y en aura un)`);
    return;
  }
  console.log("\ncontre-valeur affichée :");
  for (const c of comptes) {
    const eur = Number(c.balance) / taux;
    console.log(
      `  ${c.accountNumber}  ${Number(c.balance).toLocaleString("fr-FR", { minimumFractionDigits: 2 })} ${devise}` +
        `  ≈  ${eur.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${s.defaultCurrency}`
    );
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
