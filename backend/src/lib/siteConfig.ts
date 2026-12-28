import { lisibleSousBlanc, nomDeMarque, type BanqueHote } from "./banques.js";
import { prisma } from "./prisma.js";
import { bornerLangue } from "./devises.js";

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

/* ═══════════════════════════════════════════════════════════════════════════
   THÈME VISUEL — les listes fermées et leurs valeurs par défaut.

   Trois consommateurs les lisent : la configuration publique ci-dessous
   (ceinture : une valeur écrite à la main en base ne doit pas pouvoir casser
   les trois frontends), le schéma de validation de routes/adminSite.ts (refus
   d'une valeur hors liste à la saisie) et l'écran d'administration (menu
   déroulant). Les défauts reprennent EXACTEMENT les valeurs écrites en dur
   jusqu'ici dans shared/theme.css (section 1. Tokens) : tant qu'un
   administrateur n'a rien changé, le rendu reste rigoureusement identique.

   POURQUOI UNE LISTE FERMÉE POUR LA POLICE. Un champ libre laisserait passer
   une typo (« Montseratt ») ou une famille qui n'existe pas sur Google Fonts :
   les trois frontends retomberaient alors sur la police système, visible à
   l'œil nu. On reste sur un choix parmi huit familles éprouvées, chargées
   depuis fonts.googleapis.com dans les poids 300 → 700 — latin + latin-ext,
   ce qui couvre le français, l'espagnol et le portugais.
   ═══════════════════════════════════════════════════════════════════════════ */

export const THEME_PRIMARY_DEFAUT = "#213A38";
export const THEME_ACCENT_DEFAUT = "#5CA785";
export const THEME_SURFACE_DEFAUT = "#F0EDDE";

/** Google Fonts autorisées. Ajouter une famille ici suffit : le schéma Zod
 *  d'adminSite.ts et le sélecteur de l'onglet « Apparence » la lisent. */
export const POLICES_AUTORISEES = [
  "Montserrat",
  "Inter",
  "Poppins",
  "Lato",
  "Roboto",
  "Open Sans",
  "Nunito",
  "Work Sans",
] as const;
export const THEME_FONT_DEFAUT: (typeof POLICES_AUTORISEES)[number] = "Montserrat";

/**
 * Modes d'affichage du fond de l'écran de connexion.
 *
 * 'aucun' est le DÉFAUT : le fond posé par shared/theme.css (bande crème
 * pâle, carte claire) reste en place. C'est le comportement historique du
 * login, où le texte noir est parfaitement lisible. Les trois autres modes
 * sont des CHOIX EXPLICITES de l'administrateur :
 *   · 'image'   : photo de fond + voile noir 35 % ;
 *   · 'degrade' : dégradé diagonal de la couleur primaire ;
 *   · 'uni'     : aplat de la couleur primaire.
 *
 * Quand l'admin pique 'degrade' ou 'uni', il doit savoir que le fond devient
 * sombre et que le preset actif (ou le login.html) doit forcer les textes en
 * clair pour rester lisibles. Le preset 'pro-banque' le fait déjà. En mode
 * 'defaut' + 'degrade', le texte reste sombre et devient illisible — on s'en
 * tient donc à 'aucun' par défaut.
 */
export const LOGIN_MODES_FOND = ["aucun", "image", "degrade", "uni"] as const;
export const LOGIN_MODE_FOND_DEFAUT: (typeof LOGIN_MODES_FOND)[number] = "aucun";

/**
 * Presets de thème livrés avec le site. Chacun est une feuille de style
 * complète dans /shared/themes/<nom>.css, chargée par shared/site-config.js.
 * 'defaut' n'a pas de feuille associée : c'est shared/theme.css seul,
 * éventuellement nuancé par les quatre champs couleur/police customisables.
 */
export const THEME_PRESETS_AUTORISES = [
  "defaut",
  /* ----- Les DEUX thèmes officiels OpenBanking ----------------------------
     MODERN EK : Qonto strict, noir/blanc, pilule, cards radius 20. Base de
                 shared/theme.css posée par les PR #42-53. Chargement
                 explicite pour lier formellement une banque à cette charte.
     CLASSIC EK : thème historique, vert forêt + crème + or, boutons
                  rectangulaires radius 8, titres légers, Montserrat.
     Le super admin choisit l'un des deux par banque depuis l'écran
     admin-panel/site.html (section Thème). ---------------------------- */
  "modern-ek",
  "classic-ek",
  /* ----- Presets historiques, conservés pour compatibilité ------------- */
  "pro-banque", // vert émeraude + rouge, Crédit Agricole / Santander
  "neo-sombre", // sombre gradient violet/magenta, Revolut / N26
  "banque-privee", // ivoire + or + serif Playfair, Rothschild / Pictet
  "afrique-premium", // terracotta + bronze + motif wax, Wave / Orange Money
  "banque-fr-classique", // vert + double bandeau noir, BNP / SG / LCL
  "banque-ca-royale", // bleu royal + jaune or, RBC / Scotiabank
  "cooperative-mutualiste", // vert bouteille + crème serif, Desjardins / CM
] as const;
export const THEME_PRESET_DEFAUT: (typeof THEME_PRESETS_AUTORISES)[number] = "defaut";

export function bornerPreset(valeur: unknown): (typeof THEME_PRESETS_AUTORISES)[number] {
  return (THEME_PRESETS_AUTORISES as readonly string[]).includes(valeur as string)
    ? (valeur as (typeof THEME_PRESETS_AUTORISES)[number])
    : THEME_PRESET_DEFAUT;
}

/**
 * Modèles de page de connexion livrés. Chacun est une feuille complète
 * dans /shared/login-layouts/<nom>.css qui réorganise la disposition de
 * la page (split-screen, carte flottante, plein écran, etc.).
 * 'defaut' = pas de feuille chargée, le style auth-split historique de
 * client-app/style.css s'applique seul. Indépendant du thème.
 */
export const LOGIN_LAYOUTS_AUTORISES = [
  "defaut",
  "split", // aside vert + formulaire blanc, 50/50
  "centered", // carte flottante blanche au centre
  "glass-card", // skyline SVG + carte glassmorphism blur
  "sidebar-narrow", // image 70% à gauche + formulaire 30% à droite
  "fullscreen-steps", // plein écran dark, champ mono XL, barre d'étape
  "qr-first", // QR mis en avant, numéro en fallback
  "biometric-first", // pastille biométrique pulse + fallback
] as const;
export const LOGIN_LAYOUT_DEFAUT: (typeof LOGIN_LAYOUTS_AUTORISES)[number] = "defaut";

export function bornerLoginLayout(valeur: unknown): (typeof LOGIN_LAYOUTS_AUTORISES)[number] {
  return (LOGIN_LAYOUTS_AUTORISES as readonly string[]).includes(valeur as string)
    ? (valeur as (typeof LOGIN_LAYOUTS_AUTORISES)[number])
    : LOGIN_LAYOUT_DEFAUT;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Ramène une couleur hexadécimale à une forme utilisable. Toute valeur
 * inutilisable — null, chaîne vide, triplet court, nom CSS, ligne migrée à la
 * main — retombe sur le défaut : un token CSS absent ferait disparaître des
 * aplats entiers des trois frontends sans qu'aucune erreur ne soit levée.
 */
export function bornerCouleur(valeur: unknown, defaut: string): string {
  if (typeof valeur !== "string") return defaut;
  const v = valeur.trim();
  return HEX_RE.test(v) ? v.toUpperCase() : defaut;
}

/** Même logique pour la police et le mode de fond : la valeur doit être dans
 *  la liste fermée connue du frontend, sinon on retombe sur le défaut. */
export function bornerPolice(valeur: unknown): (typeof POLICES_AUTORISEES)[number] {
  return (POLICES_AUTORISEES as readonly string[]).includes(valeur as string)
    ? (valeur as (typeof POLICES_AUTORISEES)[number])
    : THEME_FONT_DEFAUT;
}
export function bornerModeFondLogin(valeur: unknown): (typeof LOGIN_MODES_FOND)[number] {
  return (LOGIN_MODES_FOND as readonly string[]).includes(valeur as string)
    ? (valeur as (typeof LOGIN_MODES_FOND)[number])
    : LOGIN_MODE_FOND_DEFAUT;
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
 * « Administrateur OpenBanking » alors que la banque s'appelait déjà autrement, et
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
export async function getPublicSiteConfig(banque: BanqueHote | null = null) {
  const config = await configPrincipale();
  return banque ? aLaMarqueDe(banque, config) : config;
}

/** La même configuration, sous le nom, les couleurs et le logo d'une banque affiliée. */
function aLaMarqueDe(banque: BanqueHote, config: Awaited<ReturnType<typeof configPrincipale>>) {
  const marque = nomDeMarque(banque);
  const ancien = config.brand.full.trim();
  const renommer = <T extends string | null>(texte: T): T =>
    (texte && ancien ? texte.split(ancien).join(marque.full) : texte) as T;
  // Son logo envoyé, sinon le logo généré à ses couleurs.
  const logoUrl = banque.logoUrl || `/brand/${banque.slug}/logo.svg`;

  return {
    ...config,
    locale: {
      language: banque.language ? bornerLangue(banque.language) : config.locale.language,
      languageChoice: banque.languageChoice,
      currency: banque.currency || config.locale.currency,
    },
    brand: {
      ...config.brand,
      ...marque,
      tagline: renommer(config.brand.tagline),
      logoUrl,
      cardLogoUrl: banque.logoUrl || `/brand/${banque.slug}/carte.svg`,
      faviconUrl: banque.faviconUrl || logoUrl,
      logoDisplayMode: "logo_et_nom",
    },
    hero: {
      ...config.hero,
      title: renommer(config.hero.title),
      subtitle: renommer(config.hero.subtitle),
      slides: config.hero.slides.map((s) => ({
        ...s,
        title: renommer(s.title),
        subtitle: renommer(s.subtitle),
      })),
    },
    /* Les coordonnées de la banque principale ne sont pas celles-ci. */
    footer: {
      text: renommer(config.footer.text),
      legalNotice: renommer(config.footer.legalNotice),
      contactEmail: null,
      contactPhone: null,
      contactAddress: null,
    },
    theme: {
      ...config.theme,
      // Hors thème par défaut, le navigateur garde la palette du thème choisi.
      preset: bornerPreset(banque.themePreset),
      primary: lisibleSousBlanc(bornerCouleur(banque.primaryColor, THEME_PRIMARY_DEFAUT)),
      accent: bornerCouleur(banque.secondaryColor, THEME_ACCENT_DEFAUT),
    },
  };
}

async function configPrincipale() {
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
    /* Langue et monnaie affichées : shared/i18n.js traduit et formate avec elles. */
    locale: {
      language: bornerLangue(setting.language),
      languageChoice: setting.languageChoice,
      currency: setting.defaultCurrency,
    },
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
    /**
     * Thème visuel appliqué sur :root par shared/site-config.js au chargement.
     *
     * Chaque valeur passe par un borneur : une ligne écrite à la main en base
     * (ou importée d'une autre version) ne peut pas faire disparaître un aplat
     * en renvoyant un token invalide — on retombe sur le défaut, qui est aussi
     * la valeur écrite en dur dans theme.css (section 1. Tokens).
     *
     * Les variantes (hover, press, soft, 050) ne sont PAS calculées ici : le
     * frontend les dérive de ces trois couleurs par mélange avec blanc ou
     * noir, pour qu'une unique source pilote la palette entière.
     */
    theme: {
      /**
       * Preset lu en premier par shared/site-config.js : s'il vaut autre chose
       * que 'defaut', la feuille correspondante dans /shared/themes/ est chargée
       * et les quatre tokens ci-dessous ne sont PAS appliqués (le preset dicte
       * sa propre palette, les panacher briserait la cohérence).
       */
      preset: bornerPreset(setting.themePreset),
      primary: bornerCouleur(setting.themePrimary, THEME_PRIMARY_DEFAUT),
      accent: bornerCouleur(setting.themeAccent, THEME_ACCENT_DEFAUT),
      surface: bornerCouleur(setting.themeSurface, THEME_SURFACE_DEFAUT),
      fontFamily: bornerPolice(setting.themeFontFamily),
    },
    /**
     * Écran de connexion (client-app/login.html et admin-panel/login.html).
     *
     * On DÉCIDE ICI le repli « mode image sans fichier ⇒ degrade » plutôt que
     * dans les deux pages, pour la même raison que `logoDisplayMode` : une
     * image manquante ne doit jamais faire disparaître le fond, et trancher
     * côté serveur empêche les deux login.html de diverger.
     *
     * Les deux textes sont NULL quand l'admin n'a rien saisi : les login.html
     * portent déjà leurs libellés propres (« Connexion », « Espace client »)
     * qui restent affichés tant qu'aucune valeur ne les remplace. On ne rebascule
     * PAS sur heroTitle / tagline — ce sont des accroches marketing, pas des
     * étiquettes d'écran de connexion. applyLogin dans site-config.js n'écrit
     * un textContent que si la valeur reçue est une chaîne non vide.
     */
    login: {
      /* Pack 13.2 — Modèle de page de connexion choisi dans l'admin.
         shared/site-config.js lit cette valeur et charge, si elle n'est
         pas 'defaut', la feuille /shared/login-layouts/<layout>.css qui
         réorganise la disposition (split, carte glass, plein écran, QR,
         biométrie, etc.). Indépendant du preset de thème. */
      layout: bornerLoginLayout(setting.loginLayout),
      backgroundMode:
        setting.loginBackgroundMode === "image" && !setting.loginBackgroundUrl
          ? "degrade"
          : bornerModeFondLogin(setting.loginBackgroundMode),
      backgroundUrl: setting.loginBackgroundUrl ?? null,
      title: setting.loginTitle?.trim() || null,
      subtitle: setting.loginSubtitle?.trim() || null,
    },
  };
}
