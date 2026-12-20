import { prisma } from "./prisma.js";
import { formatIban } from "./iban.js";
import { formatCustomerNumber, referenceVirement } from "./identifiers.js";
import { ibanMasque, compteMasque } from "./telegram.js";
import {
  coordonneeMasquee,
  libelleCanal,
  nomDuPays as nomPaysBancaire,
} from "./coordonneesBancaires.js";
import {
  nomDuPays as nomPaysMonde,
  libelleDe,
  SITUATIONS_PRO,
  TRANCHES_REVENUS,
  OBJETS_COMPTE,
  TYPES_PIECE,
} from "./accountOpening.js";
import { clientTransferView, incomingTransferView } from "../routes/transfers.js";

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * PORTABILITÉ DES DONNÉES (RGPD art. 20) — COMPOSITION DU FICHIER D'EXPORT
 *
 * Ce module ne fait QUE lire et projeter. Il n'écrit rien, ne crée aucune
 * écriture au grand livre, ne touche à aucun solde : un export ne doit jamais
 * pouvoir modifier la comptabilité du titulaire.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. LISTE BLANCHE, JAMAIS `omit`, JAMAIS DE SPREAD DE LIGNE PRISMA
 *
 * Chaque lecture ci-dessous porte un `select` EXPLICITE. C'est la seule
 * construction qui protège de l'AVENIR : un `omit` protège du passé — il retire
 * les colonnes secrètes CONNUES au jour où il a été écrit — mais la prochaine
 * colonne secrète ajoutée au modèle sortirait d'elle-même par un `omit`, jamais
 * par un `select`. Le produit a déjà payé cette leçon (voir SECRETS_CLIENT dans
 * lib/prisma.ts, écrit après qu'un `omit: { passwordHash: true }` eut laissé
 * partir le secret TOTP, les codes de secours et l'empreinte du code PIN).
 *
 * ⚠️ N'AJOUTER AUCUN CHAMP ICI SANS SE DEMANDER S'IL EST UN SECRET OU LA DONNÉE
 * D'UN TIERS. La liste de ce qui ne sort JAMAIS est écrite dans EXCLUSIONS
 * ci-dessous, et cette liste est RECOPIÉE DANS LE FICHIER LIVRÉ : le titulaire
 * lit lui-même ce qui a été écarté et pourquoi.
 *
 * ⚠️ ET LA RÉCIPROQUE, QUI COÛTE AUSSI CHER : une liste blanche protège des
 * fuites quand le modèle grossit, mais elle SOUS-LIVRE tout aussi silencieusement.
 * AJOUTER UNE COLONNE À `User` (ou à un modèle projeté ici) IMPOSE UNE DÉCISION
 * À CET ENDROIT : l'exporter, ou l'inscrire dans EXCLUSIONS avec son motif. Sans
 * cela, le silence tient lieu de réponse — et c'est exactement ce qui est arrivé
 * aux cinq colonnes de clôture, dont `closureRequestNote`, un texte ÉCRIT PAR LE
 * TITULAIRE LUI-MÊME, resté hors du fichier pendant que `statutDuCompte` y
 * annonçait « CLOSED » sans une date ni un motif.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. LA LIGNE DE PARTAGE AVEC LES DONNÉES DE TIERS — LA DÉCISION DU CHANTIER
 *
 * Un virement porte un BÉNÉFICIAIRE, qui est une autre personne physique. Un
 * virement REÇU porte un ÉMETTEUR, qui en est une aussi. L'article 20 §4 du
 * RGPD dit que la portabilité « ne doit pas porter atteinte aux droits et
 * libertés d'autrui » : il faut donc trancher, et la ligne retenue est
 * celle-ci, en trois règles.
 *
 *  (a) LE FAIT est la donnée du titulaire, LA COORDONNÉE est celle du tiers.
 *      Qu'il ait payé « Jean MARTIN » 250 EUR le 3 mars est SON histoire
 *      financière : sans le nom du bénéficiaire, l'export cesse d'être un
 *      relevé et devient une liste de montants sans objet — la portabilité
 *      serait vidée de son sens. Un relevé bancaire papier nomme d'ailleurs
 *      toujours la contrepartie. En revanche l'IBAN, le BIC, le routing ABA,
 *      le transit et le numéro de compte étranger de ce bénéficiaire sont
 *      les COORDONNÉES BANCAIRES D'UN TIERS : elles suffisent à le viser, à
 *      le prélever ou à l'usurper, et elles ne sont à personne d'autre que
 *      lui. Elles sortent donc MASQUÉES (quatre derniers caractères), par les
 *      helpers que le produit applique DÉJÀ à toute donnée qui quitte la
 *      banque (ibanMasque / coordonneeMasquee / compteMasque, lib/telegram.ts
 *      et lib/coordonneesBancaires.ts, dont l'en-tête porte la règle écrite :
 *      « ces messages sortent de la banque »).
 *
 *  (b) UN VIREMENT REÇU NE DONNE RIEN DE PLUS QUE CE QUE L'ÉCRAN DONNE DÉJÀ.
 *      La décision n'est pas à prendre ici : elle est déjà rendue en code par
 *      incomingTransferView (routes/transfers.ts), qui accorde au destinataire
 *      le montant, la date et le motif, mais NI l'identité de l'émetteur, NI le
 *      compte débité, NI le dialogue de l'émetteur avec la banque. On RÉUTILISE
 *      cette fonction telle quelle plutôt que d'en recopier les champs : le jour
 *      où elle sera resserrée, l'export le sera du même coup.
 *
 *  (c) L'EXPORT SUIT L'INTERFACE — SAUF SUR UN CHAMP, ET C'EST ASSUMÉ.
 *      Ce paragraphe a longtemps affirmé que « tout ce qui figure ici est déjà
 *      visible du titulaire dans son espace client ». C'ÉTAIT FAUX, sur un
 *      champ et un seul : `idDocumentNumber`, le NUMÉRO DE PIÈCE D'IDENTITÉ.
 *      Aucune route cliente ne le renvoie (GET /api/client/profile ne le porte
 *      pas ; vérifié : les seules occurrences dans routes/ sont l'ÉCRITURE à
 *      l'inscription). Cet export est donc la première et unique surface
 *      cliente qui le restitue.
 *
 *      LE CHAMP RESTE, et voici pourquoi plutôt qu'un silence : l'article 20
 *      porte sur les données FOURNIES par la personne concernée, pas sur celles
 *      que l'interface lui RÉAFFICHE. Le titulaire a saisi ce numéro lui-même à
 *      l'inscription ; le lui refuser au motif que l'écran ne le remontre pas
 *      viderait la portabilité de sa substance. C'est aussi, très concrètement,
 *      LUI qui justifie à lui seul le plafond de 3/heure, la ligne d'audit et
 *      la notification posés sur cette route (lib/authRateLimit.ts,
 *      routes/clientExport.ts) : un numéro de pièce identifie durablement une
 *      personne et ne se change pas comme un mot de passe.
 *
 *      LA RÈGLE, DONC, DANS SA FORME VRAIE : l'export ne donne RIEN qu'un
 *      administrateur ne voie déjà dans la fiche client, et rien que le
 *      titulaire n'ait fourni ou produit. Il est un sur-ensemble de l'interface
 *      CLIENTE sur ce seul champ, et tout ajout futur qui élargirait cet écart
 *      doit être argumenté ICI, à cet endroit, avant d'être écrit dans le
 *      `select`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. CE QUE L'EXPORT NE CONTIENT PAS, ET POURQUOI (résumé — détail: EXCLUSIONS)
 *
 *  · Aucun SECRET, sous aucune forme : ni empreinte de mot de passe, ni
 *    empreinte du code de connexion à six chiffres, ni empreinte du code PIN,
 *    ni secret TOTP (même chiffré), ni codes de secours, ni code de validation
 *    de virement. Un fichier exporté se copie, se met sur une clé USB, se joint
 *    à un courriel : il doit être inerte s'il est perdu.
 *  · Aucun NUMÉRO DE CARTE ni CVV, même chiffrés — le chiffrement des cartes
 *    est RÉVERSIBLE par construction (lib/crypto.ts). La carte se donne en
 *    last4, exactement comme la liste servie par GET /api/client/cards.
 *  · Aucun NOM DE STOCKAGE de pièce (ClientDocument.storedName,
 *    Transfer.documentPath) : le schéma interdit explicitement de les mettre
 *    dans une projection.
 *  · Aucune donnée de la BANQUE (secrets SMTP, jeton Telegram) : elle n'est pas
 *    le titulaire.
 *  · Aucun IDENTIFIANT INTERNE D'EMPLOYÉ (senderAdminId, decidedById,
 *    reviewedById) : le nom du conseiller figure là où le client le voit déjà,
 *    son identifiant en base n'a d'utilité que pour qui cartographie la banque.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Version du format. Un consommateur automatique doit pouvoir s'y raccrocher. */
export const FORMAT_EXPORT = "OpenBanking-EXPORT-RGPD/1";

/**
 * PLAFOND PAR COLLECTION.
 *
 * Un export est une opération LOURDE : tout est composé en mémoire, puis envoyé
 * d'un bloc. Sans borne, un dossier au très long historique ferait grossir la
 * réponse sans limite, et la route deviendrait un levier d'épuisement mémoire —
 * exactement ce que le plafond de lib/authRateLimit.ts borne en FRÉQUENCE, mais
 * pas en TAILLE.
 *
 * La troncature n'est JAMAIS silencieuse : chaque section porte `complet` et
 * `total`, et le fichier dit quoi faire quand elle est incomplète. Un droit à la
 * portabilité qui rendrait un fichier amputé sans le dire serait pire que pas
 * d'export du tout.
 */
const MAX_LIGNES = 20_000;

/** Applique le plafond et rend de quoi le DIRE dans le fichier. */
function borner<T>(lignes: T[], total: number) {
  return {
    total,
    complet: lignes.length >= total,
    /** Renseigné seulement quand la section est tronquée : sinon, aucun bruit. */
    note:
      lignes.length >= total
        ? undefined
        : `Seules les ${lignes.length} lignes les plus récentes figurent ici (sur ${total}). ` +
          "Demandez le reste à votre conseiller par la messagerie de votre espace client.",
    lignes,
  };
}

/**
 * CE QUI EST ÉCARTÉ DU FICHIER, ET LE MOTIF — recopié TEL QUEL dans l'export.
 *
 * Cette liste n'est pas de la documentation : c'est la partie du fichier qui
 * transforme un tri en DÉCISION ASSUMÉE. Le titulaire qui reçoit son export doit
 * pouvoir lire ce que la banque a retenu de lui donner et sur quel fondement,
 * plutôt que de constater un silence. C'est aussi ce qu'un contrôle relira.
 */
const EXCLUSIONS = [
  {
    quoi: "Vos mots de passe, votre code de connexion, votre code PIN, votre clé de double authentification et vos codes de secours",
    pourquoi:
      "Ce sont des SECRETS. Ils ne sont d'ailleurs pas conservés en clair par la banque, et un fichier d'export se copie, se transporte et se perd : il doit rester inoffensif s'il tombe entre d'autres mains. Ils ne vous seraient d'aucune utilité — vous les connaissez, ou vous pouvez les redéfinir depuis votre espace.",
  },
  {
    quoi: "Le numéro complet et le cryptogramme (CVV) de vos cartes",
    pourquoi:
      "Ils suffisent à payer en votre nom. Ils ne se consultent que carte par carte, à votre demande explicite, depuis votre espace client. Vos cartes figurent ici avec leurs quatre derniers chiffres, comme sur l'écran « Mes cartes ».",
  },
  {
    quoi: "Les coordonnées bancaires COMPLÈTES de vos bénéficiaires (IBAN, BIC, routing, transit, numéro de compte étranger)",
    pourquoi:
      "Ce sont les données d'AUTRES PERSONNES, pas les vôtres. L'article 20 §4 du RGPD réserve expressément le droit à la portabilité aux données qui ne portent pas atteinte aux droits d'autrui. Le FAIT que vous ayez enregistré ce bénéficiaire et que vous lui ayez viré telle somme à telle date est bien votre donnée : il figure ici en entier, avec son nom. Ses coordonnées, elles, sont réduites à leurs quatre derniers caractères — la même règle que la banque s'applique déjà partout où une coordonnée sort de ses murs.",
  },
  {
    quoi: "L'identité de l'émetteur d'un virement que vous avez REÇU",
    pourquoi:
      "Un virement reçu est l'opération de deux personnes. Vous avez droit à ce qui vous concerne — le montant, la date, le motif, le compte crédité — et c'est exactement ce que votre espace client vous montre déjà. Le compte débité et les échanges de l'émetteur avec la banque sont sa donnée à lui.",
  },
  {
    quoi: "Le contenu des pièces justificatives de votre dossier",
    pourquoi:
      "Seule la FICHE de chaque pièce figure ici (nature, nom, format, taille, date de dépôt, résultat de l'examen). Les fichiers eux-mêmes — pièce d'identité, justificatif de domicile — sont la donnée la plus sensible de votre dossier : ils se téléchargent un par un depuis votre espace client, sur une route qui revérifie votre identité, et non par un fichier unique qu'il suffirait d'intercepter une fois.",
  },
  {
    quoi: "Les décisions internes de la banque et l'identifiant de ses employés",
    pourquoi:
      "Le journal remis ici est celui de VOS événements de sécurité (connexions, échecs, approbations). Les appréciations portées par la banque sur votre dossier et l'identifiant en base des conseillers ne sont pas vos données personnelles. Le NOM du conseiller qui vous a écrit figure en revanche dans votre messagerie, comme à l'écran : il agit en qualité professionnelle.",
  },
] as const;

/* ═══════════════════════════════════════════════════════════════════════════
   PROJECTIONS
   ═══════════════════════════════════════════════════════════════════════════ */

/** Decimal Prisma → chaîne exacte. Jamais un flottant : 0.1 + 0.2 n'a pas sa
 *  place dans un fichier qui prétend rendre des montants bancaires. */
function montant(d: { toString(): string } | null | undefined): string | null {
  return d === null || d === undefined ? null : d.toString();
}

/**
 * Bénéficiaire du carnet, vu par l'export.
 *
 * Le FAIT est intégral (libellé que LE TITULAIRE a écrit, pays, canal, état,
 * dates) ; la COORDONNÉE est masquée. Voir la règle (a) de l'en-tête.
 */
function vueBeneficiaireExport(b: {
  id: string;
  label: string;
  kind: string;
  accountNumber: string | null;
  iban: string | null;
  bankName: string | null;
  country: string | null;
  channel: string | null;
  bic: string | null;
  transitNumber: string | null;
  institutionNumber: string | null;
  routingNumber: string | null;
  foreignAccountNumber: string | null;
  status: string;
  createdAt: Date;
  usableAt: Date;
  approvedAt: Date | null;
}) {
  return {
    id: b.id,
    libelle: b.label,
    type: b.kind === "INTERNAL" ? "INTERNE" : "EXTERNE",
    banque: b.bankName,
    pays: b.country,
    paysNom: nomPaysBancaire(b.country),
    canal: b.channel,
    canalLibelle: libelleCanal(b.channel),
    /* ── Coordonnées du TIERS : masquées, sans exception ────────────────── */
    ibanMasque: ibanMasque(b.iban),
    /* Le BIC identifie une BANQUE, pas une personne, et il est public
       (annuaire SWIFT) : il ne dit rien de plus que « telle banque ». Il reste
       donc en clair — mais seul, il ne permet de viser aucun compte. */
    bic: b.bic,
    compteInterneMasque: compteMasque(b.accountNumber),
    routingMasque: coordonneeMasquee(b.routingNumber),
    transitMasque: coordonneeMasquee(b.transitNumber),
    /* Le numéro d'institution canadien (3 chiffres) désigne l'établissement,
       comme le BIC : il ne vise aucun compte à lui seul. */
    institutionNumber: b.institutionNumber,
    compteEtrangerMasque: coordonneeMasquee(b.foreignAccountNumber),
    statut: b.status,
    creeLe: b.createdAt,
    utilisableAPartirDe: b.usableAt,
    valideLe: b.approvedAt,
  };
}

/**
 * Virement ÉMIS, vu par l'export.
 *
 * Part de clientTransferView — la projection que le titulaire reçoit DÉJÀ dans
 * son espace — puis RETIRE les coordonnées complètes du bénéficiaire pour les
 * remplacer par leur forme masquée. On ne recompose pas la liste des champs à
 * la main : un champ ajouté demain à clientTransferView arrivera ici, et le
 * `delete` explicite ci-dessous restera la seule chose à relire.
 */
function vueVirementEmisExport(t: Parameters<typeof clientTransferView>[0]) {
  const vue = clientTransferView(t);

  /* Ce que l'écran montre au titulaire et que l'export NE reprend PAS en
     clair : les coordonnées bancaires du bénéficiaire. Elles sont visibles
     dans son carnet parce qu'il les y a saisies lui-même et qu'il doit pouvoir
     les relire ; les FIGER dans un fichier qui se copie et se transmet est un
     autre acte, et c'est celui-là qui touche le tiers. */
  const {
    beneficiaryIban: _iban,
    beneficiaryBic: _bic,
    beneficiaryTransitNumber: _transit,
    beneficiaryInstitutionNumber: _institution,
    beneficiaryRoutingNumber: _routing,
    beneficiaryForeignAccountNumber: _compteEtranger,
    beneficiaryCoordonnees: _resume,
    ...reste
  } = vue;

  /* `beneficiaryName` n'est PAS retiré et survit dans `reste` : c'est lui qui
     fait de cette ligne un relevé plutôt qu'un montant orphelin. Voir la règle
     (a) de l'en-tête. Les clés ajoutées ci-dessous gardent la famille de noms
     de la projection réutilisée : chaque coordonnée retirée a son remplaçant
     masqué au même endroit de la fiche, ce qui rend le tri lisible à l'œil. */
  return {
    ...reste,
    sens: "EMIS" as const,
    reference: referenceVirement({ id: vue.id }),
    beneficiaryIbanMasque: ibanMasque(vue.beneficiaryIban),
    /* Le BIC identifie une BANQUE et figure à l'annuaire SWIFT public : seul,
       il ne vise aucun compte. Il reste donc en clair, comme au carnet. */
    beneficiaryBic: vue.beneficiaryBic,
    beneficiaryRoutingMasque: coordonneeMasquee(vue.beneficiaryRoutingNumber),
    beneficiaryTransitMasque: coordonneeMasquee(vue.beneficiaryTransitNumber),
    beneficiaryInstitutionNumber: vue.beneficiaryInstitutionNumber,
    beneficiaryForeignAccountMasque: coordonneeMasquee(vue.beneficiaryForeignAccountNumber),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   COMPOSITION
   ═══════════════════════════════════════════════════════════════════════════ */

export interface ContexteExport {
  /** Nom d'affichage de la banque (SiteSetting), pour l'en-tête du fichier. */
  nomBanque: string;
  /** Adresse de contact publiée, pour la voie de recours RGPD. Peut être null. */
  contactEmail: string | null;
  /** Date des exports précédents (journal d'audit), pour information. */
  exportsPrecedents: Date[];
}

/**
 * Compose l'export complet du titulaire `userId`.
 *
 * ⚠️ `userId` DOIT être le porteur du jeton (request.auth.sub) et RIEN D'AUTRE.
 * Cette fonction ne vérifie aucune autorisation : elle rend, sans discuter,
 * l'intégralité du dossier de l'identifiant qu'on lui donne. C'est l'appelant
 * qui garantit l'identité — comme le fait routes/documents.ts, qui retrouve
 * toujours le compte par le COUPLE (identifiant, request.auth.sub).
 *
 * Renvoie null si l'utilisateur n'existe pas.
 */
export async function composerExportClient(userId: string, contexte: ContexteExport) {
  // ── 1. Titulaire ─────────────────────────────────────────────────────────
  // select EXPLICITE. Toute colonne secrète de User est absente PAR
  // CONSTRUCTION : elle n'est pas nommée ici, donc elle ne peut pas sortir.
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      customerNumber: true,
      firstName: true,
      lastName: true,
      email: true,
      emailVerifiedAt: true,
      phone: true,
      phoneCountry: true,
      status: true,
      createdAt: true,
      decidedAt: true,
      // État civil
      birthDate: true,
      birthPlace: true,
      nationality: true,
      // Pièce d'identité : le NUMÉRO est bien la donnée du titulaire et a sa
      // place dans un fichier de portabilité. C'est aussi lui qui justifie à
      // lui seul le plafond et la journalisation posés sur cette route.
      idDocumentNumber: true,
      idDocumentType: true,
      idDocumentCountry: true,
      idDocumentExpiresAt: true,
      // Adresse
      addressLine1: true,
      addressLine2: true,
      postalCode: true,
      city: true,
      country: true,
      taxResidenceCountry: true,
      // Situation professionnelle et objet du compte
      employmentStatus: true,
      occupation: true,
      employerName: true,
      incomeBracket: true,
      accountPurpose: true,
      politicallyExposed: true,
      kycDeclaredAt: true,
      // Dates de sécurité (aucun secret : des horodatages)
      totpEnabledAt: true,
      /* DISPENSE DE SECOND FACTEUR accordée par la banque (routes/adminSecurity.ts).
         C'est un horodatage, exactement comme ses trois voisins — rien à deviner,
         rien à rejouer. Il est ici au titre de la règle ⚠️ du §1 : une colonne
         ajoutée à `User` impose une décision à cet endroit, et le silence ne peut
         pas en tenir lieu. Sans lui, le fichier d'un titulaire dispensé affichait
         « double authentification activée le : néant » — la même phrase que pour
         quelqu'un qui n'en a jamais voulu — et sa copie de ses propres données ne
         portait aucune trace DATÉE du jour où la banque lui a retiré cette
         protection. Or c'est le seul canal durable dont il dispose : la
         notification se noie dans la liste, l'e-mail dans une boîte. */
      totpExemptedAt: true,
      pinUpdatedAt: true,
      loginCodeUpdatedAt: true,
      /* CLÔTURE. `closureRequestNote` est le motif que le TITULAIRE a écrit
         lui-même en demandant la clôture (routes/closure.ts) : sa donnée
         personnelle, sans discussion possible, et le produit la lui réaffiche
         déjà. Les trois dates et le motif retenu par la banque suivent, sans
         quoi le fichier annonçait « CLOSED » sans dire ni quand ni pourquoi.
         `closedByAdminId` n'est PAS ici : identifiant interne d'un employé,
         déjà écarté par le motif n°6 de EXCLUSIONS. */
      closureRequestedAt: true,
      closureRequestNote: true,
      closedAt: true,
      closureReason: true,
    },
  });
  if (!user) return null;

  // ── 2. Comptes et écritures ──────────────────────────────────────────────
  const comptes = await prisma.account.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      accountNumber: true,
      iban: true,
      type: true,
      currency: true,
      balance: true,
      status: true,
      createdAt: true,
    },
  });
  const idsComptes = comptes.map((c) => c.id);

  /* LECTURE SEULE DU GRAND LIVRE. Aucune écriture n'est créée, modifiée ni
     supprimée par ce chantier : c'est la matière du relevé, telle qu'elle est
     déjà servie à routes/documents.ts pour le PDF. */
  const comptesAvecEcritures = await Promise.all(
    comptes.map(async (c) => {
      const [total, ecritures] = await Promise.all([
        prisma.ledgerEntry.count({ where: { accountId: c.id } }),
        prisma.ledgerEntry.findMany({
          where: { accountId: c.id },
          orderBy: { createdAt: "desc" },
          take: MAX_LIGNES,
          select: {
            id: true,
            createdAt: true,
            type: true,
            amount: true,
            balanceAfter: true,
            note: true,
            transferId: true,
          },
        }),
      ]);
      return {
        id: c.id,
        numero: c.accountNumber,
        iban: c.iban,
        ibanFormate: c.iban ? formatIban(c.iban) : null,
        type: c.type,
        devise: c.currency,
        solde: montant(c.balance),
        statut: c.status,
        ouvertLe: c.createdAt,
        ecritures: borner(
          ecritures
            .slice()
            .reverse()
            .map((e) => ({
              id: e.id,
              date: e.createdAt,
              sens: e.type,
              montant: montant(e.amount),
              soldeApres: montant(e.balanceAfter),
              libelle: e.note,
              virementId: e.transferId,
            })),
          total
        ),
      };
    })
  );

  // ── 3. Virements ─────────────────────────────────────────────────────────
  /* Le partage ÉMIS / REÇU se fait sur le compte DÉBITÉ, exactement comme
     GET /api/client/transfers (routes/client.ts) : un virement dont le compte
     source appartient au titulaire est le sien ; sinon il ne fait que le
     recevoir, et il n'a droit qu'au résumé (règle (b) de l'en-tête).

     Deux requêtes SÉPARÉES plutôt qu'un tri en mémoire : les deux catégories
     n'obéissent pas à la même projection, et un plafond appliqué au mélange
     tronquerait l'une au profit de l'autre. */
  const filtreEmis = { fromAccountId: { in: idsComptes } };
  const filtreRecus = {
    toAccountId: { in: idsComptes },
    NOT: { fromAccountId: { in: idsComptes } },
  };

  const [totalEmis, emis, totalRecus, recus] = await Promise.all([
    prisma.transfer.count({ where: filtreEmis }),
    prisma.transfer.findMany({
      where: filtreEmis,
      orderBy: { requestedAt: "desc" },
      take: MAX_LIGNES,
    }),
    prisma.transfer.count({ where: filtreRecus }),
    prisma.transfer.findMany({
      where: filtreRecus,
      orderBy: { requestedAt: "desc" },
      take: MAX_LIGNES,
    }),
  ]);

  // ── 4. Cartes ────────────────────────────────────────────────────────────
  /* Projection IDENTIQUE à GET /api/client/cards : ni panEncrypted, ni
     cvvEncrypted. Le chiffrement de ces deux colonnes est RÉVERSIBLE par
     construction (le titulaire doit pouvoir lire sa carte) : les livrer même
     chiffrées reviendrait à livrer la carte à qui obtient la clé. */
  const cartes = await prisma.card.findMany({
    where: { accountId: { in: idsComptes } },
    orderBy: { requestedAt: "desc" },
    select: {
      id: true,
      accountId: true,
      last4: true,
      holderName: true,
      expiryMonth: true,
      expiryYear: true,
      status: true,
      tier: true,
      format: true,
      requestedAt: true,
      decidedAt: true,
      decisionNote: true,
    },
  });

  // ── 5. Bénéficiaires ─────────────────────────────────────────────────────
  const beneficiaires = await prisma.beneficiary.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      label: true,
      kind: true,
      accountNumber: true,
      iban: true,
      bankName: true,
      country: true,
      channel: true,
      bic: true,
      transitNumber: true,
      institutionNumber: true,
      routingNumber: true,
      foreignAccountNumber: true,
      status: true,
      createdAt: true,
      usableAt: true,
      approvedAt: true,
    },
  });

  // ── 6. Notifications ─────────────────────────────────────────────────────
  // Ce que la banque a écrit AU titulaire : intégralement sa donnée.
  const [totalNotifs, notifications] = await Promise.all([
    prisma.notification.count({ where: { userId } }),
    prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: MAX_LIGNES,
      select: {
        id: true,
        type: true,
        title: true,
        body: true,
        href: true,
        readAt: true,
        createdAt: true,
      },
    }),
  ]);

  // ── 7. Messagerie ────────────────────────────────────────────────────────
  /* LES DEUX SENS : le titulaire est partie à l'échange, ce qu'il a écrit comme
     ce que la banque lui a répondu est sa correspondance.
     `senderName` (nom du conseiller, figé à l'envoi) est CONSERVÉ — il agit en
     qualité professionnelle et son nom s'affiche déjà à l'écran. `senderAdminId`
     ne sort PAS : c'est un identifiant interne, sans usage pour le titulaire et
     utile seulement à qui voudrait cartographier le personnel de la banque.
     Même arbitrage que vueMessage() dans routes/messages.ts. */
  const fil = await prisma.conversation.findUnique({
    where: { userId },
    select: { id: true, status: true, createdAt: true, lastMessageAt: true },
  });
  const [totalMessages, messagesBruts] = fil
    ? await Promise.all([
        prisma.message.count({ where: { conversationId: fil.id } }),
        prisma.message.findMany({
          where: { conversationId: fil.id },
          orderBy: { seq: "desc" },
          take: MAX_LIGNES,
          select: {
            seq: true,
            senderType: true,
            senderName: true,
            body: true,
            createdAt: true,
            readAt: true,
            /* PIÈCES JOINTES — MÉTADONNÉES SEULEMENT, comme les pièces du
               dossier au §8 : ni base64, ni contenu. Mais il fallait les
               NOMMER. Sans elles, un message qui ne portait qu'un fichier
               apparaissait dans l'export comme un corps vide : le titulaire
               lisait « rien » là où il avait envoyé son RIB. Or c'est
               précisément cet export qui fait tenir l'argument du masquage
               administratif — « la banque n'ampute pas votre droit d'accès,
               vos messages y figurent tous ». L'argument devait valoir aussi
               pour ce qui a été échangé en fichier.
               `attachmentStoredName` n'est PAS nommé ici : le nom sur le
               disque ne quitte pas le serveur. Les pièces restent
               téléchargeables une par une depuis la messagerie. */
            attachmentName: true,
            attachmentMime: true,
            attachmentSize: true,
            attachmentDeletedAt: true,
          },
        }),
      ])
    : [
        0,
        [] as {
          seq: number;
          senderType: string;
          senderName: string | null;
          body: string;
          createdAt: Date;
          readAt: Date | null;
          attachmentName: string | null;
          attachmentMime: string | null;
          attachmentSize: number | null;
          attachmentDeletedAt: Date | null;
        }[],
      ];

  const messagerie = {
    ouverteLe: fil?.createdAt ?? null,
    dernierMessageLe: fil?.lastMessageAt ?? null,
    messages: borner(
      messagesBruts
        .slice()
        .reverse()
        .map((m) => ({
          seq: m.seq,
          auteur: m.senderType === "ADMIN" ? ("BANQUE" as const) : ("CLIENT" as const),
          auteurNom: m.senderName,
          corps: m.body,
          envoyeLe: m.createdAt,
          luLe: m.readAt,
          /* null quand le message n'en portait pas. `supprimeeLe` renseigné =
             la banque a effacé le fichier du serveur (seul chemin
             d'effacement du modèle Message) ; la mention subsiste, et c'est
             elle qui empêche un échange de disparaître sans trace. */
          pieceJointe: m.attachmentName
            ? {
                nom: m.attachmentName,
                type: m.attachmentMime,
                octets: m.attachmentSize,
                supprimeeLe: m.attachmentDeletedAt,
              }
            : null,
        })),
      totalMessages
    ),
  };

  // ── 8. Pièces du dossier — MÉTADONNÉES SEULEMENT ─────────────────────────
  /* Pas de base64 du contenu, et c'est délibéré : ce sont les fichiers les plus
     sensibles du produit (une carte d'identité ne se change pas, une fuite est
     définitive). Les embarquer ferait un fichier énorme ET un SECOND canal de
     sortie pour la donnée que le schéma protège le plus. Ils restent
     téléchargeables un par un depuis l'espace client.
     `storedName` n'est pas nommé ici : le schéma interdit de le projeter. */
  const pieces = await prisma.clientDocument.findMany({
    where: { userId },
    orderBy: { uploadedAt: "desc" },
    select: {
      id: true,
      kind: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
      status: true,
      uploadedAt: true,
      reviewedAt: true,
      reviewNote: true,
      expiresAt: true,
    },
  });

  // ── 9. Événements de sécurité ────────────────────────────────────────────
  /* UNIQUEMENT actorType = SYSTEM et entityType = "User" avec SON identifiant :
     ce sont SES connexions, SES échecs, SES approbations par QR code. Les
     lignes actorType = ADMIN portent la DÉCISION DE LA BANQUE sur son dossier
     (motif de refus, motif de suspension, note d'examen d'une pièce) et
     l'identité de l'employé qui l'a prise : ce n'est pas sa donnée, c'est
     l'appréciation d'un tiers sur lui.

     `meta` est un Json LIBRE : une action future y écrira n'importe quoi. On ne
     le déverse donc PAS en vrac — LISTE BLANCHE de clés dont le sens est
     vérifié aujourd'hui (ip, motif, contexte). `sessionId` en est écarté :
     identifiant interne. `from`/`to` aussi : noms trop génériques pour qu'on
     puisse garantir qu'une action future n'y mettra pas la donnée d'un tiers. */
  const CLES_META_AUTORISEES = ["ip", "motif", "contexte"] as const;
  const [totalEvenements, evenements] = await Promise.all([
    prisma.auditLog.count({ where: { actorType: "SYSTEM", entityType: "User", entityId: userId } }),
    prisma.auditLog.findMany({
      where: { actorType: "SYSTEM", entityType: "User", entityId: userId },
      orderBy: { createdAt: "desc" },
      take: MAX_LIGNES,
      select: { action: true, meta: true, createdAt: true },
    }),
  ]);

  const evenementsProjetes = evenements.map((e) => {
    const detail: Record<string, unknown> = {};
    const meta = e.meta;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      for (const cle of CLES_META_AUTORISEES) {
        const valeur = (meta as Record<string, unknown>)[cle];
        if (typeof valeur === "string" || typeof valeur === "number") detail[cle] = valeur;
      }
    }
    return { date: e.createdAt, evenement: e.action, detail };
  });

  // ── Assemblage ───────────────────────────────────────────────────────────
  return {
    /**
     * EN-TÊTE : ce que c'est, quand, pour qui, et ce qui en a été écarté.
     * C'est cet en-tête qui distingue un export assumé d'un vidage de base.
     */
    export: {
      format: FORMAT_EXPORT,
      objet: "Portabilité des données personnelles (RGPD, article 20)",
      etabliPar: contexte.nomBanque,
      genereLe: new Date().toISOString(),
      titulaire: {
        numeroClient: formatCustomerNumber(user.customerNumber),
        nom: `${user.firstName} ${user.lastName}`.trim(),
      },
      sections: [
        "titulaire",
        "comptes (avec les écritures du grand livre)",
        "virementsEmis",
        "virementsRecus",
        "cartes",
        "beneficiaires",
        "notifications",
        "messagerie",
        "piecesDuDossier (fiches seules)",
        "evenementsDeSecurite",
      ],
      /** ⚠️ Recopié depuis EXCLUSIONS : ce que la banque a retenu, et pourquoi. */
      nonInclus: EXCLUSIONS,
      montantsEtDates:
        "Les montants sont des chaînes de caractères décimales exactes (jamais des nombres à virgule flottante). Les dates sont au format ISO 8601, en temps universel (UTC).",
      exportsPrecedents: contexte.exportsPrecedents,
      recours: contexte.contactEmail
        ? `Pour toute question sur ce fichier ou sur le traitement de vos données, écrivez à ${contexte.contactEmail}, ou depuis la messagerie de votre espace client.`
        : "Pour toute question sur ce fichier ou sur le traitement de vos données, écrivez depuis la messagerie de votre espace client.",
    },

    titulaire: {
      numeroClient: user.customerNumber,
      numeroClientFormate: formatCustomerNumber(user.customerNumber),
      prenom: user.firstName,
      nom: user.lastName,
      email: user.email,
      emailVerifieLe: user.emailVerifiedAt,
      telephone: user.phone,
      telephonePays: user.phoneCountry,
      telephonePaysNom: nomPaysMonde(user.phoneCountry),
      statutDuCompte: user.status,
      relationOuverteLe: user.createdAt,
      dossierValideLe: user.decidedAt,
      etatCivil: {
        dateDeNaissance: user.birthDate,
        lieuDeNaissance: user.birthPlace,
        nationalite: user.nationality,
        nationaliteNom: nomPaysMonde(user.nationality),
      },
      adresse: {
        ligne1: user.addressLine1,
        ligne2: user.addressLine2,
        codePostal: user.postalCode,
        ville: user.city,
        pays: user.country,
        paysNom: nomPaysMonde(user.country),
        paysDeResidenceFiscale: user.taxResidenceCountry,
        paysDeResidenceFiscaleNom: nomPaysMonde(user.taxResidenceCountry),
      },
      situationProfessionnelle: {
        code: user.employmentStatus,
        libelle: libelleDe(SITUATIONS_PRO, user.employmentStatus),
        profession: user.occupation,
        employeur: user.employerName,
        trancheDeRevenus: user.incomeBracket,
        trancheDeRevenusLibelle: libelleDe(TRANCHES_REVENUS, user.incomeBracket),
      },
      objetDuCompte: {
        code: user.accountPurpose,
        libelle: libelleDe(OBJETS_COMPTE, user.accountPurpose),
        /** null = la question n'a jamais été posée (voir schema.prisma). */
        personnePolitiquementExposee: user.politicallyExposed,
      },
      pieceDIdentite: {
        type: user.idDocumentType,
        typeLibelle: libelleDe(TYPES_PIECE, user.idDocumentType),
        numero: user.idDocumentNumber,
        paysEmetteur: user.idDocumentCountry,
        paysEmetteurNom: nomPaysMonde(user.idDocumentCountry),
        expireLe: user.idDocumentExpiresAt,
      },
      declarationSurLHonneurSigneeLe: user.kycDeclaredAt,
      /* Le titulaire lit sa propre demande de clôture, sa date, et la décision
         de la banque. `statutDuCompte` vaut « CLOSED » plus haut : ce bloc est
         ce qui lui donne un sens. */
      cloture: {
        demandeeLe: user.closureRequestedAt,
        /** Texte écrit par le titulaire lui-même, tel quel. */
        motifDeLaDemande: user.closureRequestNote,
        prononceeLe: user.closedAt,
        /** Motif écrit par la banque au moment de la décision. */
        motifRetenuParLaBanque: user.closureReason,
      },
      securite: {
        doubleAuthentificationActiveeLe: user.totpEnabledAt,
        /* `null` = aucune dispense en cours. Une date = depuis quand la banque
           dispense ce compte de double authentification, à la demande du
           titulaire. Les deux clés ne sont jamais renseignées ensemble :
           activer un second facteur éteint la dispense dans la même écriture
           (routes/security.ts), et la dispense efface le second facteur
           (routes/adminSecurity.ts). */
        dispenseDeDoubleAuthentificationLe: user.totpExemptedAt,
        codePinDefiniLe: user.pinUpdatedAt,
        codeDeConnexionDefiniLe: user.loginCodeUpdatedAt,
      },
    },

    comptes: comptesAvecEcritures,

    virementsEmis: borner(emis.map(vueVirementEmisExport), totalEmis),

    /* Projection RÉUTILISÉE TELLE QUELLE — pas un champ de plus, pas un champ
       de moins, pas même une valeur réécrite : voir la règle (b) de l'en-tête.
       Elle porte déjà `sens: "ENTRANT"`. Le jour où routes/transfers.ts la
       resserrera, l'export se resserrera du même coup, sans qu'on y touche. */
    virementsRecus: borner(recus.map(incomingTransferView), totalRecus),

    cartes: cartes.map((c) => ({
      id: c.id,
      compteId: c.accountId,
      quatreDerniersChiffres: c.last4,
      porteur: c.holderName,
      expiration:
        c.expiryMonth && c.expiryYear
          ? `${String(c.expiryMonth).padStart(2, "0")}/${c.expiryYear}`
          : null,
      statut: c.status,
      gamme: c.tier,
      format: c.format,
      demandeeLe: c.requestedAt,
      decideeLe: c.decidedAt,
      messageDeLaBanque: c.decisionNote,
    })),

    beneficiaires: beneficiaires.map(vueBeneficiaireExport),

    notifications: borner(
      notifications
        .slice()
        .reverse()
        .map((n) => ({
          type: n.type,
          titre: n.title,
          corps: n.body,
          lien: n.href,
          recueLe: n.createdAt,
          lueLe: n.readAt,
        })),
      totalNotifs
    ),

    messagerie,

    piecesDuDossier: pieces.map((p) => ({
      id: p.id,
      nature: p.kind,
      nomDuFichierDepose: p.originalName,
      format: p.mimeType,
      tailleOctets: p.sizeBytes,
      statut: p.status,
      deposeeLe: p.uploadedAt,
      examineeLe: p.reviewedAt,
      motifDeLExamen: p.reviewNote,
      expireLe: p.expiresAt,
      /* Le fichier lui-même ne voyage pas ici : voir l'en-tête de la section. */
      contenuInclus: false,
    })),

    evenementsDeSecurite: borner(evenementsProjetes.slice().reverse(), totalEvenements),
  };
}
