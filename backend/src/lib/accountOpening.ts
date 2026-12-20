/* ═══════════════════════════════════════════════════════════════════════════
   RÉFÉRENTIEL DE L'OUVERTURE DE COMPTE

   Un seul endroit décrit ce qu'une banque demande à l'ouverture : la liste des
   pays (avec leur indicatif téléphonique), les situations professionnelles, les
   tranches de revenus, les objets de compte et les types de pièce d'identité.

   POURQUOI ICI, ET PAS DANS LE FORMULAIRE :
   ce même référentiel sert TROIS consommateurs — le schéma zod qui refuse une
   valeur inventée, le formulaire d'inscription qui remplit ses listes
   déroulantes, et la fiche client du back-office qui retraduit un code stocké
   en libellé lisible. Recopier ces listes dans chacun d'eux, c'est se garantir
   qu'un jour l'un des trois dérive : un client choisirait une option que le
   serveur refuse, ou l'administration afficherait un code brut « rev_3 » à la
   place d'une tranche de revenus.

   CE QUI EST STOCKÉ EN BASE, c'est le CODE (« salarie », « CI », « rev_2 »),
   jamais le libellé. Un libellé se réécrit — « Franc CFA » devient « F CFA » —
   sans qu'aucune fiche déjà enregistrée ne change de sens.
   ═══════════════════════════════════════════════════════════════════════════ */

/* ───────────────────────────────────────────────────────────────────────────
   PAYS ET INDICATIFS TÉLÉPHONIQUES

   Table écrite en texte plutôt qu'en tableau d'objets : 140 lignes de
   `{ code: "FR", nom: "France", indicatif: "33" }` seraient illisibles et
   invitent la faute de frappe. Une ligne = un pays, trois champs séparés par
   « | », plus un QUATRIÈME facultatif. L'analyse se fait une fois au
   chargement du module.

   ⚠️ Ces indicatifs sont ceux de l'UIT E.164. Plusieurs pays partagent le même
   (+1 pour les États-Unis, le Canada, la République dominicaine… ; +7 pour la
   Russie et le Kazakhstan) : on ne peut donc PAS retrouver LE pays depuis un
   numéro, seulement la liste de ceux qui partagent son indicatif. C'est pour
   cela que le pays est stocké à part (User.phoneCountry) : il vient du choix du
   demandeur, jamais d'une déduction.

   ── QUATRIÈME CHAMP : LONGUEUR NATIONALE ATTENDUE ────────────────────────
   « FR|France|33|9 » se lit : un numéro français compte 9 chiffres une fois le
   zéro interurbain retiré. « BE|Belgique|32|8-9 » accepte les deux longueurs.

   POURQUOI. Le contrôle global de l'E.164 (7 à 15 chiffres, indicatif compris)
   laissait passer « +33 12345 » : sept chiffres au total, donc valide à ses
   yeux, et parfaitement injoignable. Or l'obligation du téléphone n'existe que
   parce que c'est par lui que le conseiller rappelle un dossier incomplet — un
   numéro injoignable satisfait la règle sans rendre le service qui la justifie.

   ⚠️ CE CHAMP EST FACULTATIF, ET C'EST VOULU. Un pays sans longueur inscrite
   retombe sur la fenêtre 7-15 de l'E.164 : mieux vaut accepter un numéro
   douteux d'un pays qu'on ne connaît pas que refuser le numéro exact d'un
   client réel. On ne renseigne donc que les pays dont la règle est établie —
   les pays d'ouverture effectifs. Compléter cette colonne est sans risque pour
   les numéros DÉJÀ enregistrés : rien ne les revalide.
   ─────────────────────────────────────────────────────────────────────────── */
const TABLE_PAYS = `
FR|France|33|9
BE|Belgique|32|8-9
CH|Suisse|41|9
LU|Luxembourg|352
DE|Allemagne|49
ES|Espagne|34|9
PT|Portugal|351|9
IT|Italie|39
NL|Pays-Bas|31|9
GB|Royaume-Uni|44|9-10
IE|Irlande|353
AT|Autriche|43
DK|Danemark|45
SE|Suède|46
NO|Norvège|47
FI|Finlande|358
IS|Islande|354
PL|Pologne|48
CZ|Tchéquie|420
SK|Slovaquie|421
HU|Hongrie|36
RO|Roumanie|40
BG|Bulgarie|359
GR|Grèce|30
HR|Croatie|385
SI|Slovénie|386
RS|Serbie|381
BA|Bosnie-Herzégovine|387
MK|Macédoine du Nord|389
AL|Albanie|355
ME|Monténégro|382
EE|Estonie|372
LV|Lettonie|371
LT|Lituanie|370
MT|Malte|356
CY|Chypre|357
MC|Monaco|377
AD|Andorre|376
LI|Liechtenstein|423
SM|Saint-Marin|378
UA|Ukraine|380
MD|Moldavie|373
BY|Biélorussie|375
RU|Russie|7
TR|Turquie|90
MA|Maroc|212|9
DZ|Algérie|213|9
TN|Tunisie|216|8
LY|Libye|218
EG|Égypte|20
MR|Mauritanie|222
SN|Sénégal|221|9
CI|Côte d'Ivoire|225|10
ML|Mali|223|8
BF|Burkina Faso|226|8
NE|Niger|227
TG|Togo|228
BJ|Bénin|229
GN|Guinée|224
GW|Guinée-Bissau|245
GM|Gambie|220
SL|Sierra Leone|232
LR|Liberia|231
GH|Ghana|233
NG|Nigeria|234
CM|Cameroun|237|9
GA|Gabon|241
CG|Congo|242
CD|République démocratique du Congo|243
TD|Tchad|235
CF|République centrafricaine|236
GQ|Guinée équatoriale|240
ST|Sao Tomé-et-Principe|239
AO|Angola|244
MZ|Mozambique|258
ZA|Afrique du Sud|27
NA|Namibie|264
BW|Botswana|267
ZW|Zimbabwe|263
ZM|Zambie|260
MW|Malawi|265
TZ|Tanzanie|255
KE|Kenya|254
UG|Ouganda|256
RW|Rwanda|250
BI|Burundi|257
ET|Éthiopie|251
DJ|Djibouti|253
SO|Somalie|252
SD|Soudan|249
CV|Cap-Vert|238
MG|Madagascar|261
MU|Maurice|230
KM|Comores|269
SC|Seychelles|248
US|États-Unis|1|10
CA|Canada|1|10
MX|Mexique|52
BR|Brésil|55
AR|Argentine|54
CL|Chili|56
CO|Colombie|57
PE|Pérou|51
VE|Venezuela|58
EC|Équateur|593
UY|Uruguay|598
PY|Paraguay|595
BO|Bolivie|591
CR|Costa Rica|506
PA|Panama|507
DO|République dominicaine|1
HT|Haïti|509
JM|Jamaïque|1
TT|Trinité-et-Tobago|1
CU|Cuba|53
GT|Guatemala|502
HN|Honduras|504
SV|Salvador|503
NI|Nicaragua|505
CN|Chine|86
JP|Japon|81
KR|Corée du Sud|82
IN|Inde|91
PK|Pakistan|92
BD|Bangladesh|880
LK|Sri Lanka|94
TH|Thaïlande|66
VN|Viêt Nam|84
PH|Philippines|63
ID|Indonésie|62
MY|Malaisie|60
SG|Singapour|65
HK|Hong Kong|852
TW|Taïwan|886
AE|Émirats arabes unis|971
SA|Arabie saoudite|966
QA|Qatar|974
KW|Koweït|965
BH|Bahreïn|973
OM|Oman|968
JO|Jordanie|962
LB|Liban|961
IL|Israël|972
IQ|Irak|964
IR|Iran|98
SY|Syrie|963
YE|Yémen|967
AF|Afghanistan|93
KZ|Kazakhstan|7
UZ|Ouzbékistan|998
AZ|Azerbaïdjan|994
GE|Géorgie|995
AM|Arménie|374
AU|Australie|61
NZ|Nouvelle-Zélande|64
`;

export type Pays = {
  code: string;
  nom: string;
  indicatif: string;
  /** Longueur(s) du numéro NATIONAL, si la règle du pays est établie. */
  longueurNationale?: { min: number; max: number };
};

/** « 9 » → 9..9 ; « 8-9 » → 8..9 ; absent ou illisible → aucune contrainte. */
function analyserLongueur(champ: string | undefined): { min: number; max: number } | undefined {
  const brut = (champ ?? "").trim();
  if (!brut) return undefined;
  const m = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(brut);
  if (!m) return undefined;
  const min = Number(m[1]);
  const max = m[2] ? Number(m[2]) : min;
  if (!min || max < min) return undefined;
  return { min, max };
}

/** Liste des pays, triée par nom pour l'affichage (accents ignorés au tri). */
export const PAYS: Pays[] = TABLE_PAYS.split("\n")
  .map((ligne) => ligne.trim())
  .filter((ligne) => ligne.length > 0)
  .map((ligne) => {
    // `noUncheckedIndexedAccess` rend chaque case possiblement absente : une
    // ligne malformée doit sortir une entrée vide plutôt que planter au
    // chargement du module — la banque entière démarre derrière ce fichier.
    const [code = "", nom = "", indicatif = "", longueur] = ligne.split("|");
    const p: Pays = { code, nom, indicatif: `+${indicatif}` };
    const bornes = analyserLongueur(longueur);
    if (bornes) p.longueurNationale = bornes;
    return p;
  })
  .filter((p) => p.code.length === 2 && p.nom !== "" && p.indicatif.length > 1)
  .sort((a, b) => a.nom.localeCompare(b.nom, "fr"));

const PAYS_PAR_CODE = new Map(PAYS.map((p) => [p.code, p]));

export function estPaysConnu(code: string): boolean {
  return PAYS_PAR_CODE.has(code);
}

/** Indicatif « +225 » du pays, ou null si le code n'est pas au référentiel. */
export function indicatifDuPays(code: string): string | null {
  return PAYS_PAR_CODE.get(code)?.indicatif ?? null;
}

export function nomDuPays(code: string | null | undefined): string | null {
  if (!code) return null;
  return PAYS_PAR_CODE.get(code)?.nom ?? null;
}

/* ───────────────────────────────────────────────────────────────────────────
   NUMÉRO DE TÉLÉPHONE — NORMALISATION VERS LA FORME INTERNATIONALE

   Le formulaire propose un indicatif (le pays choisi par l'administration est
   présélectionné) et un champ où le client tape son numéro comme il le dit :
   « 07 00 11 22 33 ». Ce qui est ÉCRIT EN BASE est toujours la forme
   internationale « +2250700112233 » — une seule forme, comparable, appelable
   depuis n'importe où, et lisible telle quelle par un opérateur.

   Si le client a lui-même écrit son indicatif (« +225 07 … »), on le respecte
   sans le préfixer une seconde fois : on ne fabrique jamais « +225+225 ».
   ─────────────────────────────────────────────────────────────────────────── */

/* ⚠️ LE ZÉRO DE TÊTE — LE PIÈGE DE CETTE FONCTION, ET LA RAISON DE CETTE LISTE

   Dans la quasi-totalité des pays, le zéro qui commence un numéro composé
   localement est un PRÉFIXE INTERURBAIN (« trunk prefix ») : il ne s'écrit
   jamais derrière un indicatif pays. « +33 06 12 34 56 78 » n'aboutit nulle
   part, « +33 6 12 34 56 78 » aboutit.

   MAIS il existe des pays où ce zéro FAIT PARTIE du numéro et doit être
   conservé. La Côte d'Ivoire en est un depuis le passage à dix chiffres de
   2021 : le numéro international s'écrit « +225 07 00 11 22 33 », zéro compris.
   L'Italie en est un autre, de longue date.

   Le retirer partout produisait deux résultats DIFFÉRENTS pour un même numéro
   selon la façon dont le client le tapait — « 07 00 11 22 33 » donnait
   « +225700112233 » (injoignable) tandis que « +225 07 00 11 22 33 » donnait
   « +2250700112233 ». C'est exactement le genre d'écart qui ne se voit qu'au
   moment où un conseiller essaie d'appeler.

   ⚠️ CETTE LISTE EST À COMPLÉTER À MESURE. Elle ne contient que les pays dont
   la règle est établie ici. Pour un pays absent, un numéro saisi avec son zéro
   local perd ce zéro : si un titulaire signale un numéro injoignable dans un
   pays qui n'y figure pas, c'est ICI qu'il faut ajouter son code — pas dans la
   fiche du client. Les numéros DÉJÀ enregistrés ne sont jamais réécrits par un
   ajout à cette liste ; seules les saisies suivantes en bénéficient. */
const ZERO_CONSERVE = new Set(["CI", "IT"]);

/** Bornes de l'UIT E.164 : au plus 15 chiffres. En dessous de 7, ce n'est pas
 *  un numéro joignable — c'est une saisie tronquée. */
const MIN_CHIFFRES = 7;
const MAX_CHIFFRES = 15;

export type ResultatTelephone =
  | {
      ok: true;
      valeur: string;
      /**
       * Pays RÉELLEMENT retenu — à écrire dans User.phoneCountry, JAMAIS le
       * code choisi dans la liste.
       *
       * Le défaut corrigé : quand le demandeur tapait un numéro déjà
       * international (« +225 07 … »), cette fonction ignorait à juste titre
       * l'indicatif choisi dans la liste, mais la route écrivait quand même le
       * code de la liste. La ligne enregistrée se contredisait — un numéro
       * ivoirien avec « indicatif choisi : France » — et la fiche du back-office
       * l'affichait en toutes lettres.
       *
       * `null` signifie « on ne sait pas » : indicatif absent du référentiel.
       * Mieux vaut une colonne vide qu'une valeur fausse — la colonne est
       * nullable précisément pour cela.
       */
      paysRetenu: string | null;
    }
  | { ok: false; message: string };

/**
 * Pays dont l'indicatif préfixe ce numéro international, du plus long au plus
 * court. Peut en renvoyer PLUSIEURS : « +1 » désigne les États-Unis, le Canada,
 * la République dominicaine… C'est pourquoi on ne devine JAMAIS seul.
 */
function paysDeLIndicatif(chiffres: string): Pays[] {
  let meilleur = 0;
  let trouves: Pays[] = [];
  for (const p of PAYS) {
    const ind = p.indicatif.slice(1);
    if (!chiffres.startsWith(ind)) continue;
    if (ind.length > meilleur) {
      meilleur = ind.length;
      trouves = [p];
    } else if (ind.length === meilleur) {
      trouves.push(p);
    }
  }
  return trouves;
}

export function normaliserTelephone(saisie: string, paysCode: string): ResultatTelephone {
  const pays = PAYS_PAR_CODE.get(paysCode);
  if (!pays) {
    return {
      ok: false,
      message: "Indicatif téléphonique inconnu : choisissez un pays dans la liste.",
    };
  }
  const indicatif = pays.indicatif;

  const brut = String(saisie ?? "").trim();
  if (!brut) return { ok: false, message: "Le numéro de téléphone est obligatoire." };

  // Espaces, points, tirets, parenthèses : c'est la manière dont un numéro
  // s'écrit à la main, pas une erreur. On les retire sans rien reprocher.
  const international = brut.startsWith("+");
  const chiffres = brut.replace(/\D+/g, "");
  if (!chiffres) {
    return { ok: false, message: "Numéro de téléphone invalide : il ne contient aucun chiffre." };
  }

  let complet: string;
  /** Pays dont on est sûr, et dont la longueur nationale servira au contrôle. */
  let retenu: Pays | null;

  if (international) {
    // Le client a écrit son indicatif lui-même : on ne touche à rien, et
    // surtout on ne le préfixe pas une seconde fois.
    complet = chiffres;

    const candidats = paysDeLIndicatif(chiffres);
    if (candidats.length === 0) {
      /* Indicatif absent du référentiel (~150 pays y figurent, pas tous) : on
         accepte le numéro — refuser celui d'un client réel serait pire — mais
         on ne prétend pas connaître son pays. */
      retenu = null;
    } else if (candidats.some((c) => c.code === paysCode)) {
      /* L'indicatif tapé correspond au pays choisi : le choix du demandeur
         tranche l'ambiguïté des indicatifs partagés (+1, +7). */
      retenu = pays;
    } else if (candidats.length === 1) {
      // Un seul pays possible, et ce n'est pas celui de la liste : le NUMÉRO
      // fait foi, c'est lui qu'un conseiller composera.
      retenu = candidats[0]!;
    } else {
      /* Plusieurs pays partagent cet indicatif et aucun n'est celui choisi :
         rien ne permet de trancher. On refuse plutôt que d'enregistrer un
         couple faux — le demandeur corrige d'un clic dans la liste. */
      const noms = candidats.map((c) => c.nom).join(", ");
      return {
        ok: false,
        message:
          `Votre numéro commence par l'indicatif ${candidats[0]!.indicatif}, qui ne correspond pas au pays ` +
          `choisi dans la liste (${pays.nom}, ${indicatif}). Cet indicatif est partagé par : ${noms}. ` +
          "Choisissez le pays de votre numéro dans la liste, ou saisissez votre numéro sans indicatif.",
      };
    }
  } else {
    const national = ZERO_CONSERVE.has(paysCode) ? chiffres : chiffres.replace(/^0+/, "");
    if (!national) {
      return { ok: false, message: "Numéro de téléphone invalide." };
    }
    complet = indicatif.slice(1) + national;
    retenu = pays;
  }

  if (complet.length < MIN_CHIFFRES || complet.length > MAX_CHIFFRES) {
    return {
      ok: false,
      message:
        `Numéro de téléphone invalide : un numéro international compte entre ${MIN_CHIFFRES} ` +
        `et ${MAX_CHIFFRES} chiffres, indicatif compris. Vérifiez que vous n'avez pas saisi ` +
        `l'indicatif ${indicatif} deux fois — il est déjà choisi dans la liste à gauche.`,
    };
  }

  /* ── Longueur NATIONALE, quand le pays la connaît ─────────────────────────
     La fenêtre 7-15 de l'E.164 est celle du NUMÉRO ENTIER : elle laissait
     passer « +33 12345 », qui la satisfait et ne sonne nulle part. Le pays
     étant connu à cet instant, on applique sa règle quand elle est écrite. */
  const bornes = retenu?.longueurNationale;
  if (bornes) {
    const national = complet.slice(retenu!.indicatif.length - 1);
    if (national.length < bornes.min || national.length > bornes.max) {
      const attendu =
        bornes.min === bornes.max
          ? `${bornes.min} chiffres`
          : `entre ${bornes.min} et ${bornes.max} chiffres`;
      return {
        ok: false,
        message:
          `Ce numéro ne peut pas être appelé : un numéro ${retenu!.indicatif} (${retenu!.nom}) compte ` +
          `${attendu} après l'indicatif, et vous en avez saisi ${national.length}. C'est par ce numéro que ` +
          "votre conseiller vous rappellera si votre dossier est incomplet : vérifiez-le.",
      };
    }
  }

  return { ok: true, valeur: `+${complet}`, paysRetenu: retenu?.code ?? null };
}

/* ───────────────────────────────────────────────────────────────────────────
   NOMENCLATURES DE L'ENTRÉE EN RELATION

   Ces listes sont volontairement COURTES. Une nomenclature de 40 professions
   n'est pas remplie honnêtement : le demandeur choisit la première ligne
   plausible. On demande donc une SITUATION (fermée, exploitable) et une
   PROFESSION en texte libre (informative, jamais utilisée pour trier).
   ─────────────────────────────────────────────────────────────────────────── */

export type Option = { code: string; libelle: string };

/** Situation professionnelle déclarée. */
export const SITUATIONS_PRO: Option[] = [
  { code: "salarie", libelle: "Salarié(e)" },
  { code: "fonctionnaire", libelle: "Agent de la fonction publique" },
  { code: "independant", libelle: "Indépendant(e) / profession libérale" },
  { code: "dirigeant", libelle: "Chef d'entreprise / dirigeant(e)" },
  { code: "commercant", libelle: "Commerçant(e) / artisan" },
  { code: "agriculteur", libelle: "Agriculteur(rice)" },
  { code: "etudiant", libelle: "Étudiant(e)" },
  { code: "retraite", libelle: "Retraité(e)" },
  { code: "sans_emploi", libelle: "Sans emploi" },
  { code: "autre", libelle: "Autre situation" },
];

/**
 * Situations pour lesquelles la PROFESSION exercée est exigée : demander « quel
 * métier » à un étudiant ou à une personne sans emploi n'a pas de réponse, et
 * un champ obligatoire sans réponse possible se remplit d'un point.
 */
export const SITUATIONS_AVEC_PROFESSION = new Set([
  "salarie",
  "fonctionnaire",
  "independant",
  "dirigeant",
  "commercant",
  "agriculteur",
]);

/**
 * Tranches de revenus ANNUELS NETS, exprimées sans unité monétaire : la banque
 * peut tenir ses comptes en euros comme en francs CFA, et une tranche libellée
 * « 20 000 € » deviendrait fausse le jour où la devise par défaut change. Le
 * libellé porte donc l'ordre de grandeur, l'unité étant celle de la devise de
 * l'établissement (SiteSetting.defaultCurrency).
 */
export const TRANCHES_REVENUS: Option[] = [
  { code: "rev_0", libelle: "Aucun revenu" },
  { code: "rev_1", libelle: "Moins de 10 000 par an" },
  { code: "rev_2", libelle: "De 10 000 à 25 000 par an" },
  { code: "rev_3", libelle: "De 25 000 à 50 000 par an" },
  { code: "rev_4", libelle: "De 50 000 à 100 000 par an" },
  { code: "rev_5", libelle: "Plus de 100 000 par an" },
];

/** Usage principal annoncé du compte. */
export const OBJETS_COMPTE: Option[] = [
  { code: "quotidien", libelle: "Gestion des dépenses courantes" },
  { code: "salaire", libelle: "Domiciliation de salaire ou de pension" },
  { code: "epargne", libelle: "Épargne" },
  { code: "professionnel", libelle: "Activité professionnelle" },
  { code: "international", libelle: "Virements internationaux / famille à l'étranger" },
  { code: "autre", libelle: "Autre usage" },
];

/** Type de la pièce d'identité présentée. */
export const TYPES_PIECE: Option[] = [
  { code: "cni", libelle: "Carte nationale d'identité" },
  { code: "passeport", libelle: "Passeport" },
  { code: "titre_sejour", libelle: "Titre de séjour" },
  { code: "permis", libelle: "Permis de conduire" },
];

const CODES = (options: Option[]) => options.map((o) => o.code);

export const CODES_SITUATIONS_PRO = CODES(SITUATIONS_PRO);
export const CODES_REVENUS = CODES(TRANCHES_REVENUS);
export const CODES_OBJETS_COMPTE = CODES(OBJETS_COMPTE);
export const CODES_TYPES_PIECE = CODES(TYPES_PIECE);

/** Code → libellé, pour la fiche client du back-office. Le code inconnu est
 *  rendu tel quel : mieux vaut afficher « rev_9 » que rien du tout. */
export function libelleDe(options: Option[], code: string | null | undefined): string | null {
  if (!code) return null;
  return options.find((o) => o.code === code)?.libelle ?? code;
}

/* ───────────────────────────────────────────────────────────────────────────
   ÂGE À L'OUVERTURE

   Un compte ouvert au nom d'un mineur exige un représentant légal, une pièce
   supplémentaire et une convention distincte : OpenBanking ne sait rien faire de
   tout cela. Le refus est donc posé à l'inscription, avec sa raison, plutôt
   que découvert par un conseiller trois jours plus tard.

   La borne haute (120 ans) n'est pas une règle métier : c'est un garde-fou de
   saisie. « 1902 » tapé pour « 1992 » passerait toutes les autres validations.
   ─────────────────────────────────────────────────────────────────────────── */
export const AGE_MINIMUM = 18;
export const AGE_MAXIMUM = 120;

/**
 * « 1990-03-17 » → Date à MIDI UTC.
 *
 * Midi et non minuit : le modèle le documente déjà (schema.prisma, birthDate).
 * Une date de naissance posée à 00:00 UTC s'affiche « la veille » pour tout
 * lecteur situé à l'ouest de Greenwich — le titulaire verrait sa propre date de
 * naissance décalée d'un jour sur son relevé.
 */
export function analyserDateDeNaissance(
  saisie: string
): { ok: true; valeur: Date } | { ok: false; message: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(saisie ?? "").trim());
  if (!m)
    return { ok: false, message: "Date de naissance invalide (format attendu : JJ/MM/AAAA)." };

  const [, a, mo, j] = m;
  const annee = Number(a);
  const mois = Number(mo);
  const jour = Number(j);
  const date = new Date(Date.UTC(annee, mois - 1, jour, 12, 0, 0, 0));

  // Le constructeur accepte le 31 février et le reporte au 3 mars : on vérifie
  // que la date reconstruite est bien celle qui a été saisie.
  if (
    date.getUTCFullYear() !== annee ||
    date.getUTCMonth() !== mois - 1 ||
    date.getUTCDate() !== jour
  ) {
    return { ok: false, message: "Cette date de naissance n'existe pas." };
  }

  const maintenant = new Date();
  const age = ageEnAnnees(date, maintenant);
  if (age < AGE_MINIMUM) {
    return {
      ok: false,
      message:
        `L'ouverture d'un compte en ligne est réservée aux personnes majeures (${AGE_MINIMUM} ans révolus). ` +
        "Pour un compte au nom d'un mineur, le représentant légal doit contacter un conseiller.",
    };
  }
  if (age > AGE_MAXIMUM) {
    return { ok: false, message: "Date de naissance invalide : vérifiez l'année saisie." };
  }

  return { ok: true, valeur: date };
}

function ageEnAnnees(naissance: Date, reference: Date): number {
  let age = reference.getUTCFullYear() - naissance.getUTCFullYear();
  const moisEcoules = reference.getUTCMonth() - naissance.getUTCMonth();
  if (moisEcoules < 0 || (moisEcoules === 0 && reference.getUTCDate() < naissance.getUTCDate())) {
    age -= 1;
  }
  return age;
}

/**
 * Date d'expiration d'une pièce d'identité, à midi UTC comme la date de
 * naissance et pour la même raison.
 *
 * Une pièce PÉRIMÉE est refusée dès la saisie. Ce n'est pas de la rigidité :
 * une pièce expirée ne prouve plus l'identité, le dossier serait rejeté par le
 * conseiller de toute façon, et le demandeur l'aurait appris après plusieurs
 * jours d'attente au lieu de trois secondes.
 */
export function analyserDateExpirationPiece(
  saisie: string
): { ok: true; valeur: Date } | { ok: false; message: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(saisie ?? "").trim());
  if (!m)
    return { ok: false, message: "Date d'expiration invalide (format attendu : JJ/MM/AAAA)." };

  const [, a, mo, j] = m;
  const annee = Number(a);
  const mois = Number(mo);
  const jour = Number(j);
  const date = new Date(Date.UTC(annee, mois - 1, jour, 12, 0, 0, 0));
  if (
    date.getUTCFullYear() !== annee ||
    date.getUTCMonth() !== mois - 1 ||
    date.getUTCDate() !== jour
  ) {
    return { ok: false, message: "Cette date d'expiration n'existe pas." };
  }

  const aujourdhui = new Date();
  if (date.getTime() < aujourdhui.getTime()) {
    return {
      ok: false,
      message:
        "Cette pièce d'identité est expirée. Présentez une pièce en cours de validité : " +
        "une pièce périmée ne permet pas d'ouvrir un compte.",
    };
  }
  if (annee > aujourdhui.getUTCFullYear() + 30) {
    return { ok: false, message: "Date d'expiration invalide : vérifiez l'année saisie." };
  }

  return { ok: true, valeur: date };
}
