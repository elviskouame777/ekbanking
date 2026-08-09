import { prisma } from "./prisma.js";

export const SINGLETON_ID = "singleton";

/** Renvoie la ligne de configuration, en la créant avec ses valeurs par défaut au premier appel. */
export async function getSiteSetting() {
  const existing = await prisma.siteSetting.findUnique({ where: { id: SINGLETON_ID } });
  if (existing) return existing;
  return prisma.siteSetting.create({ data: { id: SINGLETON_ID } });
}

/**
 * Nom d'affichage par défaut d'un conseiller : « Conseiller » + la marque du moment.
 *
 * COMPOSÉ À CHAQUE APPEL, JAMAIS STOCKÉ AILLEURS. La marque vit dans
 * SiteSetting (brandPrefix + brandSuffix), qu'un administrateur peut changer
 * depuis « Site web » ; recopier le nom de la banque dans une constante — ou
 * dans une variable d'environnement — le ferait réapparaître le jour du
 * changement de marque, en contradiction avec l'enseigne affichée partout
 * ailleurs. C'est exactement ce qui s'était produit : le compte initial portait
 * « Administrateur EKBANKING » alors que la banque s'appelait déjà autrement, et
 * ce nom partait tel quel dans la messagerie du client.
 *
 * Deux appelants, et ils ne font pas la même chose :
 *   · seed.ts — nomme le compte initial d'une installation neuve ;
 *   · routes/admin.ts — PROPOSE ce libellé à un administrateur déjà créé, qui
 *     reste libre de le refuser (GET /api/admin/profile → `suggestion`).
 * Aucun des deux ne le réécrit automatiquement plus tard : AdminUser.name est
 * une valeur choisie, pas une vue calculée. Le jour où la marque change, le
 * back-office signale l'écart au lieu de renommer les gens dans leur dos.
 */
export async function nomConseillerParDefaut(): Promise<string> {
  const setting = await getSiteSetting();
  const marque = `${setting.brandPrefix}${setting.brandSuffix}`.trim();
  // Marque vidée par l'admin : « Conseiller » seul reste juste et lisible.
  return marque ? `Conseiller ${marque}` : "Conseiller";
}

/**
 * Charge la configuration publique consommée par les 3 frontends.
 * Aucune donnée sensible ici : cet objet est servi sans authentification.
 */
export async function getPublicSiteConfig() {
  const [setting, slides, images] = await Promise.all([
    getSiteSetting(),
    prisma.heroSlide.findMany({
      where: { active: true },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    }),
    prisma.siteImage.findMany({
      where: { active: true },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    }),
  ]);

  return {
    brand: {
      prefix: setting.brandPrefix,
      suffix: setting.brandSuffix,
      full: `${setting.brandPrefix}${setting.brandSuffix}`,
      tagline: setting.tagline,
      logoUrl: setting.logoUrl,
      cardLogoUrl: setting.cardLogoUrl,
      faviconUrl: setting.faviconUrl,
      /**
       * Mode d'affichage de la marque, consommé par shared/site-config.js.
       *
       * On NE renvoie « logo_seul » que si un logo existe réellement : sans
       * fichier, masquer le texte ferait disparaître la marque entièrement des
       * trois frontends. Le repli est décidé ici, une fois, plutôt que dans
       * chacune des pages.
       */
      logoDisplayMode: setting.logoUrl ? setting.logoDisplayMode : "logo_et_nom",
    },
    hero: {
      title: setting.heroTitle,
      subtitle: setting.heroSubtitle,
      slides: slides.map((s) => ({
        id: s.id,
        imageUrl: s.imageUrl,
        eyebrow: s.eyebrow,
        title: s.title,
        subtitle: s.subtitle,
        ctaLabel: s.ctaLabel,
        ctaHref: s.ctaHref,
      })),
    },
    images: images.map((i) => ({
      id: i.id,
      section: i.section,
      imageUrl: i.imageUrl,
      alt: i.alt,
      caption: i.caption,
    })),
    footer: {
      text: setting.footerText,
      legalNotice: setting.legalNotice,
      contactEmail: setting.contactEmail,
      contactPhone: setting.contactPhone,
      contactAddress: setting.contactAddress,
    },
  };
}
