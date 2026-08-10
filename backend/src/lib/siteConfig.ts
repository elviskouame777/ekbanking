import { prisma } from "./prisma.js";

export const SINGLETON_ID = "singleton";

/* ═══════════════════════════════════════════════════════════════════════════
   TAILLE D'AFFICHAGE DU LOGO — LES BORNES, ÉCRITES UNE SEULE FOIS

   Trois consommateurs les lisent : le schéma de validation de
   routes/adminSite.ts (refus d'une valeur hors bornes), la configuration
   publique ci-dessous (ceinture : une ligne écrite à la main en base ne doit
   pas pouvoir casser l'en-tête des trois frontends) et l'écran
   d'administration, qui affiche les mêmes chiffres à l'administrateur.

   POURQUOI 56 EN HAUT. Mesuré sur téléphone 375 × 812 avec un logo 282 × 100 :
   28 px (le défaut) donne une barre de 81 px, 56 px une barre de 109 px,
   64 px une barre de 117 px. À 72 px la marque quitte la ligne du bouton à
   trois traits et la barre passe à 181 px — 22 % de la hauteur d'écran. On
   s'arrête au double du défaut, nettement avant ce point de rupture.

   POURQUOI 16 EN BAS. En dessous, un logotype n'est plus identifiable ; et le
   réglage sert à AGRANDIR, la borne basse n'est là que pour empêcher le zéro.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Hauteur écrite en dur dans shared/theme.css avant ce réglage. */
export const LOGO_HAUTEUR_DEFAUT = 28;
export const LOGO_HAUTEUR_MIN = 16;
export const LOGO_HAUTEUR_MAX = 56;

/**
 * Ramène une hauteur dans les bornes. Toute valeur inutilisable — null,
 * NaN, une ligne migrée à la main, une base antérieure à la colonne — retombe
 * sur le défaut, jamais sur 0 : un logo de hauteur nulle disparaîtrait de la
 * barre de tête sans qu'aucune erreur ne soit levée.
 */
export function bornerHauteurLogo(valeur: unknown): number {
  const n = typeof valeur === "number" ? valeur : Number(valeur);
  if (!Number.isFinite(n)) return LOGO_HAUTEUR_DEFAUT;
  return Math.min(LOGO_HAUTEUR_MAX, Math.max(LOGO_HAUTEUR_MIN, Math.round(n)));
}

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
      /**
       * Hauteur d'affichage du logo À L'ÉCRAN, en pixels, consommée par
       * shared/site-config.js qui la pose sur la variable CSS `--ek-logo-h`.
       *
       * Bornée ICI et pas seulement à l'écriture : la validation de
       * routes/adminSite.ts protège la saisie de l'administrateur, elle ne
       * protège pas d'une ligne modifiée directement en base ou restaurée
       * depuis une sauvegarde d'une autre version. Le frontend borne une
       * troisième fois — la barre de tête des trois frontends est trop facile
       * à casser pour se contenter d'un seul verrou.
       *
       * Ni les e-mails (lib/mailer.ts, plafond 44 × 200 px, jamais
       * d'agrandissement) ni les PDF (lib/pdf.ts, cadre 120 × 40 pt) ne lisent
       * cette valeur : voir la note du schéma Prisma.
       */
      logoHeightPx: bornerHauteurLogo(setting.logoHeightPx),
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
