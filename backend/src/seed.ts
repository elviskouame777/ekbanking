import { prisma } from "./lib/prisma.js";
import { hashPassword } from "./lib/auth.js";
import { env } from "./lib/env.js";
import { SINGLETON_ID, getSiteSetting, nomConseillerParDefaut } from "./lib/siteConfig.js";
import { EMAIL_MODELES } from "./lib/mailer.js";

/**
 * Administrateur initial. Idempotent : ne fait rien si l'e-mail existe déjà.
 * La recherche ignore la casse, sinon relancer le seed avec « Admin@… » créerait
 * un SECOND administrateur à côté de « admin@… ».
 *
 * ⚠️ CE SEED NE RENOMME PERSONNE, et c'est délibéré. Sur une base déjà peuplée
 * il sort au `return` ci-dessous sans jamais toucher au compte existant : un
 * `update` ici écraserait à CHAQUE déploiement (start:prod le rejoue) le nom
 * qu'un administrateur vient de choisir depuis son écran. Le renommage d'un
 * compte déjà créé passe donc par PUT /api/admin/profile/name (routes/admin.ts),
 * qui le journalise ; la valeur ci-dessous ne concerne que les installations
 * neuves.
 */
async function seedAdmin() {
  const email = env.seedAdminEmail.trim().toLowerCase();
  const existing = await prisma.adminUser.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  });
  if (existing) {
    console.log(
      `Admin déjà présent: ${env.seedAdminEmail} — nom inchangé (voir PUT /api/admin/profile/name).`
    );
    return;
  }

  /* Le nom que le CLIENT lira au-dessus des réponses de sa banque. SEED_ADMIN_NAME
     laissée vide (cas par défaut) ⇒ « Conseiller <marque> », composé depuis
     SiteSetting pour que la marque ne soit figée nulle part. */
  const name = env.seedAdminName || (await nomConseillerParDefaut());

  await prisma.adminUser.create({
    data: {
      email,
      passwordHash: await hashPassword(env.seedAdminPassword),
      name,
      role: "SUPERADMIN",
    },
  });
  console.log(
    `Admin créé: ${env.seedAdminEmail} / ${env.seedAdminPassword} — nom affiché: « ${name} »`
  );
}

/**
 * Visuels de marque livrés avec le produit (shared/img/*.svg).
 * L'admin pourra les remplacer par ses propres médias depuis « Site web ».
 */
const HERO_SLIDES = [
  {
    imageUrl: "/shared/img/hero-1.svg",
    eyebrow: "Validation manuelle",
    title: "Aucune opération n'est automatique",
    subtitle:
      "Ouverture de compte, virement, carte : chaque demande est examinée puis validée par un administrateur avant d'être exécutée.",
    ctaLabel: "Ouvrir un compte",
    ctaHref: "/app/register.html",
    position: 0,
  },
  {
    imageUrl: "/shared/img/hero-2.svg",
    eyebrow: "Contrôle humain",
    title: "Une décision, une personne, une trace",
    subtitle:
      "Chaque validation porte le nom de son auteur et la date de sa décision. Rien ne bouge sans qu'on sache qui l'a autorisé.",
    ctaLabel: "Accéder à mon espace",
    ctaHref: "/app/login.html",
    position: 1,
  },
  {
    imageUrl: "/shared/img/hero-3.svg",
    eyebrow: "Cartes virtuelles",
    title: "Votre carte, délivrée après vérification",
    subtitle:
      "Demandez votre carte virtuelle depuis votre espace client : elle est activée une fois votre dossier contrôlé.",
    ctaLabel: "Demander un accès",
    ctaHref: "/app/register.html",
    position: 2,
  },
];

const SITE_IMAGES = [
  {
    section: "gallery",
    imageUrl: "/shared/img/section-1.svg",
    alt: "Lignes de registre empilées, de longueurs inégales, alignées sur une règle verticale",
    caption: "Comptes — le détail de vos soldes et de vos écritures, ligne par ligne.",
    position: 0,
  },
  {
    section: "gallery",
    imageUrl: "/shared/img/section-2.svg",
    alt: "Faisceau d'arcs reliant deux pôles, avec un point de contrôle au sommet",
    caption: "Virements — chaque transfert passe par un point de contrôle avant d'arriver.",
    position: 1,
  },
  {
    section: "gallery",
    imageUrl: "/shared/img/section-3.svg",
    alt: "Deux rectangles arrondis superposés en oblique, avec une puce dorée",
    caption: "Cartes — vos cartes virtuelles, émises après examen de votre demande.",
    position: 2,
  },
  {
    section: "gallery",
    imageUrl: "/shared/img/section-4.svg",
    alt: "Anneaux concentriques refermés sur un noyau doré",
    caption: "Sécurité — accès protégé, décisions journalisées, données cloisonnées.",
    position: 3,
  },
  {
    section: "gallery",
    imageUrl: "/shared/img/section-5.svg",
    alt: "Barres croissantes reliées par une ligne de jalons pointillée",
    caption: "Historique — l'ensemble de vos opérations, conservées et consultables.",
    position: 4,
  },
  {
    section: "gallery",
    imageUrl: "/shared/img/section-6.svg",
    alt: "Deux disques qui se recouvrent, leur intersection éclairée d'un point doré",
    caption: "Accompagnement — une équipe joignable derrière chaque validation.",
    position: 5,
  },
];

/** Diapositives d'accueil par défaut. Idempotent : ne s'exécute que si la table est vide. */
async function seedHeroSlides() {
  const count = await prisma.heroSlide.count();
  if (count > 0) {
    console.log(`Diapositives déjà présentes (${count}) — aucune création.`);
    return;
  }

  await prisma.heroSlide.createMany({ data: HERO_SLIDES });
  console.log(`${HERO_SLIDES.length} diapositives d'accueil créées.`);
}

/** Illustrations de la vitrine par défaut. Idempotent : ne s'exécute que si la table est vide. */
async function seedSiteImages() {
  const count = await prisma.siteImage.count();
  if (count > 0) {
    console.log(`Illustrations déjà présentes (${count}) — aucune création.`);
    return;
  }

  await prisma.siteImage.createMany({ data: SITE_IMAGES });
  console.log(`${SITE_IMAGES.length} illustrations de section créées.`);
}

/**
 * Renseigne le logo et le logo de carte s'ils sont encore nuls.
 * Ne réécrit jamais un logo déjà choisi par l'administrateur.
 */
async function seedBrandLogos() {
  const setting = await getSiteSetting();

  const data: { logoUrl?: string; cardLogoUrl?: string } = {};
  if (!setting.logoUrl) data.logoUrl = "/shared/img/logo.svg";
  if (!setting.cardLogoUrl) data.cardLogoUrl = "/shared/img/logo-card.svg";

  if (Object.keys(data).length === 0) {
    console.log("Logos déjà renseignés — aucune modification.");
    return;
  }

  await prisma.siteSetting.update({ where: { id: SINGLETON_ID }, data });
  console.log(`Logos par défaut renseignés: ${Object.keys(data).join(", ")}`);
}

/**
 * Modèles d'e-mails livrés avec le produit (catalogue : lib/mailer.ts).
 *
 * STRICTEMENT IDEMPOTENT et NON DESTRUCTIF : une clé déjà présente en base n'est
 * jamais réécrite. Le seed tourne à chaque déploiement (start:prod) ; réécrire
 * ici effacerait à chaque mise en ligne le texte que l'administrateur a rédigé.
 * La remise au texte d'origine se demande explicitement depuis le back-office
 * (POST /api/admin/config/templates/:cle/reinitialiser).
 *
 * ⚠️ « verification_email » reproduit à l'identique le courrier de confirmation
 * d'adresse qui existait avant les modèles : c'est le seul e-mail branché sur un
 * parcours client (routes/verify.ts), il doit partir exactement comme avant.
 */
async function seedEmailTemplates() {
  const existantes = await prisma.emailTemplate.findMany({ select: { cle: true } });
  const dejaLa = new Set(existantes.map((t) => t.cle));

  const aCreer = EMAIL_MODELES.filter((m) => !dejaLa.has(m.cle)).map((m) => ({
    cle: m.cle,
    libelle: m.libelle,
    sujet: m.sujet,
    corpsHtml: m.corpsHtml,
    actif: true,
  }));

  if (aCreer.length === 0) {
    console.log(`Modèles d'e-mails déjà présents (${dejaLa.size}) — aucune création.`);
    return;
  }

  // skipDuplicates : deux instances qui démarrent en même temps ne se marchent pas dessus.
  await prisma.emailTemplate.createMany({ data: aCreer, skipDuplicates: true });
  console.log(
    `${aCreer.length} modèle(s) d'e-mail créé(s): ${aCreer.map((t) => t.cle).join(", ")}`
  );
}

async function main() {
  await seedAdmin();
  await seedHeroSlides();
  await seedSiteImages();
  await seedBrandLogos();
  await seedEmailTemplates();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
