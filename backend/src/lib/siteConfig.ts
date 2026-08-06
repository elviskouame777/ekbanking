import { prisma } from "./prisma.js";

export const SINGLETON_ID = "singleton";

/** Renvoie la ligne de configuration, en la créant avec ses valeurs par défaut au premier appel. */
export async function getSiteSetting() {
  const existing = await prisma.siteSetting.findUnique({ where: { id: SINGLETON_ID } });
  if (existing) return existing;
  return prisma.siteSetting.create({ data: { id: SINGLETON_ID } });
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
