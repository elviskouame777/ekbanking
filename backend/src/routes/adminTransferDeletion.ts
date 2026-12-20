import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { lockAccounts, recomputeAccountChain, NegativeBalanceError } from "../lib/ledger.js";
import { deletePrivateDocument } from "../lib/privateFiles.js";
import { ledgerSnapshot } from "./admin.js";
import { referenceVirement } from "../lib/identifiers.js";
import { nomDuPays, libelleCanal } from "../lib/coordonneesBancaires.js";
import { montantLisible } from "../lib/telegram.js";

/* ═══════════════════════════════════════════════════════════════════════════
   SUPPRIMER UN VIREMENT DÉJÀ EXÉCUTÉ — CE QU'ON DÉTRUIT, CE QU'ON GARDE,
   ET POURQUOI CE N'EST PAS UN BOUTON COMME LES AUTRES.

   C'est le raisonnement qu'on relira dans un an. Il est long parce que la
   demande contient une contradiction apparente — « supprimer » ET « garder
   toutes les traces » — et que l'arbitrage, une fois oublié, est indevinable.

   ── 1. UN VIREMENT EXÉCUTÉ, C'EST DE L'ARGENT DÉJÀ DÉPLACÉ ────────────────
   Un virement au statut COMPLETED a produit des ÉCRITURES au grand livre :
   un DÉBIT chez l'émetteur, et — s'il était INTERNE — un CRÉDIT chez le
   destinataire. Ces écritures SONT le relevé du client : la route du grand
   livre, le relevé PDF et « Dernières opérations » ne lisent rien d'autre.

   Il n'existe donc PAS de troisième voie. Retirer la ligne du relevé, c'est
   retirer l'écriture ; et retirer l'écriture DÉPLACE LE SOLDE :
     · retirer un DÉBIT de X fait REMONTER le compte de X ;
     · retirer un CRÉDIT de X fait DESCENDRE le compte de X.
   Garder le solde tout en retirant la ligne produirait un relevé dont les
   opérations ne somment plus au solde affiché — un document faux sur sa
   propre face. C'est très exactement ce que la chaîne `balanceAfter` sert à
   rendre détectable, et ce que lib/ledger.ts interdit par construction.

   D'où la règle d'écran : la confirmation ANNONCE L'IMPACT CHIFFRÉ AVANT
   d'agir (montant, comptes touchés, solde avant / solde après pour CHACUN).
   Un conseiller qui clique ne doit pas découvrir le déplacement après coup.
   C'est le rôle de GET …/deletion-impact, qui ne modifie rien.

   ── 2. QUE DEVIENT LE VIREMENT LUI-MÊME ? — LA QUESTION TRANCHÉE ──────────
   Deux options se présentaient :
     (a) le garder en base dans un état « retiré » (colonnes deletedAt…) et le
         filtrer partout où il s'affiche ;
     (b) l'EFFACER vraiment de la table Transfer, et faire porter la trace au
         journal d'audit.

   ▸ CHOIX RETENU : (b), l'effacement réel — précédé d'une archive complète.

   POURQUOI. L'objet de cette fonction est qu'un virement N'APPARAISSE PLUS
   chez le client. L'option (a) atteint ce but par DISCIPLINE : il faudrait
   ajouter `deletedAt: null` à GET /api/client/transfers, à l'export RGPD
   (lib/exportDonnees.ts), à l'avis de virement (routes/documents.ts), à la
   liste et au détail admin, aux compteurs — et à tout lecteur futur de la
   table. UN SEUL oubli, aujourd'hui ou dans deux ans, fait RÉAPPARAÎTRE chez
   le client le virement qu'on lui avait dit supprimé : la panne exacte que la
   fonction existe pour empêcher. L'option (b) ne peut pas échouer ainsi : ce
   qui n'existe plus ne se ré-affiche jamais par distraction, et les routes qui
   le cherchaient par identifiant répondent naturellement 404.

   Ce n'est pas non plus un renversement de doctrine. Le produit masque plutôt
   qu'il n'efface là où la trace EST l'objet — Message.hiddenAt (une
   correspondance bancaire), UserStatus/AccountStatus CLOSED (des entités qui
   continuent d'exister juridiquement). Mais il EFFACE DÉJÀ POUR DE BON les
   écritures du grand livre : DELETE /api/admin/ledger/:entryId le dit noir sur
   blanc — « la ligne d'origine disparaît vraiment, le journal d'audit est donc
   la SEULE trace ». Or ce sont les lignes qui PORTENT L'ARGENT. Il aurait été
   incohérent de détruire l'écriture et de garder pieusement l'ordre qui l'a
   produite. Ici, l'ordre et ses écritures partent ENSEMBLE, archivés ensemble.

   CE QUE LA BANQUE PERD, DIT FRANCHEMENT — et il faut le dire, pas l'enjoliver :
     · C'EST IRRÉVERSIBLE. Il n'y a pas de « défaire ». Un conseiller qui
       supprime la mauvaise ligne ne peut que la REBÂTIR à la main depuis la
       trace d'audit : mêmes montants, mêmes dates, mais des identifiants
       neufs. La protection contre l'erreur est donc EN AMONT — impact chiffré
       annoncé, motif écrit obligatoire — jamais en aval.
     · ON PERD LE TYPAGE. Le dossier survit en JSON dans AuditLog.meta, que
       rien ne contraint et qu'aucune migration ne fera évoluer avec le schéma.
       C'est pourquoi la trace ci-dessous est VERSIONNÉE (`version`) et
       volontairement redondante : elle recopie les libellés (pays, canal) à
       côté des codes, et les numéros de compte à côté des identifiants, pour
       rester lisible même si les tables de correspondance changent.
     · ON PERD LES LIENS. beneficiaryId, decidedById, les jointures Prisma : il
       ne reste que ce que la trace a recopié.
     · LA RÉFÉRENCE MEURT. Un client qui présente un avis « VIR-XXXXXXXXXX » ne
       trouvera plus l'opération : le back-office répondra « introuvable », et
       non « supprimé le … ». Seule une recherche au journal d'audit sur
       entityId la retrouve. C'est le prix du mot « supprimer ».

   ── 3. CE QUE LA TRACE DOIT PERMETTRE ─────────────────────────────────────
   Reconstituer le virement des mois plus tard SANS la table Transfer. Elle
   porte donc : identifiant et référence, sens et type, montant et devise,
   date de demande et date d'exécution, bénéficiaire et ses coordonnées,
   comptes émetteur et destinataire (numéro, IBAN, titulaire, devise), LES
   ÉCRITURES SUPPRIMÉES UNE PAR UNE (montant, sens, date, solde après, note),
   les soldes AVANT et APRÈS de chaque compte, le motif écrit et l'auteur.

   AUCUN SECRET n'y entre. Transfer porte `validationCode`, `codeSubmitted`,
   `documentPath`, `documentOriginalName` : AuditLog se relit, s'exporte et se
   sauvegarde — même règle que lib/exportDonnees.ts. On garde les HORODATAGES
   du parcours (un code a été demandé, vérifié, un justificatif reçu), qui
   suffisent à reconstituer le dossier, jamais les valeurs.

   ⚠️ ET ELLE S'ÉCRIT DANS LA TRANSACTION (§ 4 bis de la route), pas après.
   Une trace écrite après le commit destructeur peut échouer alors que l'argent
   a déjà bougé : c'est « un effacement sans trace », et cela a été mesuré ici.
   Voir le commentaire du § 4 bis pour le détail de l'arbitrage.

   ⚠️ AUCUN ÉCRAN NE LIT ENCORE CE JOURNAL. Aucune route d'administration ne
   sert AuditLog et aucune page du back-office ne l'affiche : la reconstitution
   passe aujourd'hui par l'exploitant de la base. Ce n'est pas propre à cette
   fonction (DELETE /api/admin/ledger/:id vit déjà avec cette limite), mais
   c'est la première où le journal porte SEUL de l'argent déplacé sur DEUX
   comptes. Faute de le corriger ici, on le DIT — dans le message de succès
   rendu au conseiller et dans l'aide du bouton — plutôt que de le taire.

   ── 3 bis. LE JUSTIFICATIF DU CLIENT PART AVEC LE VIREMENT ────────────────
   `Transfer.documentPath` est la seule référence au fichier déposé par le
   client, chiffré au repos dans private-uploads/. Détruire la ligne sans
   effacer le fichier laisserait une pièce d'identité sur le serveur sans
   propriétaire — introuvable, et hors de portée de toute demande d'effacement,
   puisque son nom de stockage est (justement) exclu de la trace. La route
   l'efface APRÈS le commit et donc après la trace, comme le fait
   routes/clientDocuments.ts : un fs.rm ne s'annule pas avec une transaction, le
   pire cas doit rester « un fichier qui survit », jamais « une trace manquante ».

   ── 4. POURQUOI CE FICHIER NE PASSE PAS PAR deleteLedgerEntry() ───────────
   deleteLedgerEntry() ouvre SA PROPRE transaction à chaque appel. Un virement
   interne touche DEUX comptes : deux appels = deux transactions, et entre les
   deux, le débit est retiré alors que le crédit ne l'est pas encore —
   l'émetteur est remonté de X pendant que le destinataire n'a pas bougé. Ce
   projet a déjà mesuré 25 incohérences sur 25 tours pour une faute de cette
   famille (lecture puis écriture séparées).
   On réutilise donc ses DEUX ROUAGES INTERNES — lockAccounts() et
   recomputeAccountChain() — dans UNE SEULE transaction. La chaîne des soldes
   n'est ni contournée ni réécrite : c'est la même autorité, appelée une fois
   par compte, à la fin, verrous déjà posés.

   ── 5. ORDRE DES ORDRES SQL : NON NÉGOCIABLE ──────────────────────────────
   La clé étrangère est ON DELETE SET NULL :
     LedgerEntry_transferId_fkey … ON DELETE SET NULL   (migration init, l.185)
   Supprimer la ligne Transfer EN PREMIER n'échouerait PAS : Postgres mettrait
   `transferId = NULL` sur les écritures et LES LAISSERAIT au grand livre.
   L'argent resterait déplacé, la ligne resterait au relevé du client, et le
   seul lien permettant de les retrouver serait perdu — panne silencieuse et
   irrattrapable. L'ordre est donc, toujours :
     1. verrouiller les comptes touchés (ordre commun, anti-interblocage) ;
     2. LIRE les écritures (`transferId`, jamais un rapprochement montant/date) ;
     3. calculer les soldes après, et REFUSER si l'un devient négatif ;
     4. ÉCRIRE LA TRACE — avant tout acte destructeur, dans la même transaction ;
     5. SUPPRIMER LES ÉCRITURES ;
     6. revendiquer et supprimer le virement en UN ordre conditionnel unique ;
     7. rejouer les DEUX chaînes ;
     puis, HORS transaction : effacer le justificatif du disque.
   Toute inversion de 5 et 6 est un défaut critique. Sortir 4 de la transaction
   en est un autre, et il a été mesuré : voir le § 4 bis de la route.
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Motif écrit, sur le gabarit le plus strict du projet (routes/clientDocuments.ts) :
 * `trim().min(5)`. Un motif d'un caractère n'est pas un motif, et cet acte-ci est le
 * plus grave du back-office — il détruit des écritures comptables.
 *
 * ⚠️ LES CARACTÈRES DE CONTRÔLE SONT RETIRÉS AVANT LA MESURE DE LONGUEUR, et ce
 * n'est pas de l'hygiène : ce motif part dans une colonne `jsonb`, que Postgres
 * REFUSE de composer si elle contient U+0000 (« unsupported Unicode escape
 * sequence »). Même filtre et même raison qu'au corps d'un message
 * (normaliserCorps, routes/messages.ts) et qu'au nom affiché d'un administrateur
 * (routes/admin.ts). Sans lui, un octet nul faisait échouer l'écriture de la
 * TRACE — c'est-à-dire, la trace étant désormais dans la transaction, un refus
 * de suppression que rien n'expliquait au conseiller.
 */
const MOTIF_TROP_COURT =
  "Un motif écrit est obligatoire (5 caractères minimum) : il est la seule explication qui survivra au virement supprimé.";

const suppressionSchema = z.object({
  reason: z
    .string({
      required_error: MOTIF_TROP_COURT,
      invalid_type_error: "Le motif doit être du texte.",
    })
    .transform((valeur) =>
      valeur
        // Contrôles C0/C1 → espace (un motif n'a ni saut de ligne ni tabulation),
        // puis les espaces répétés ramenés à un seul.
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .refine((valeur) => valeur.length >= 5, MOTIF_TROP_COURT)
    .refine((valeur) => valeur.length <= 280, "Motif trop long (280 caractères maximum)"),
});

/* ═══════════════════════════════════════════════════════════════════════════
   BUDGET DE LA TRANSACTION — CHOISI, PAS HÉRITÉ.

   `prisma.$transaction(fn)` sans options s'arrête au bout de 5 000 ms (défaut de
   la bibliothèque ; lib/prisma.ts n'en configure aucun). Or cette route est la
   plus coûteuse du produit : elle rejoue les DEUX chaînes de soldes, là où
   DELETE /api/admin/ledger/:id n'en rejoue qu'une, et le rejeu réécrit UNE PAR
   UNE toutes les écritures postérieures de chaque compte.

   MESURÉ sur ce serveur, virement interne, N écritures postérieures par compte :
     avec le défaut de 5 000 ms   N =  2 000 →  3 791 ms, HTTP 200
                                  N =  3 500 →  5 011 ms, ÉCHEC par expiration
     avec le budget ci-dessous    N =  3 500 →  8 618 ms, HTTP 200
                                  N = 12 000 → 25 956 ms, HTTP 200
   soit environ 1,1 ms par écriture réécrite, les deux comptes confondus. Le
   compte de démonstration en porte 118 ; un compte courant de quelques années
   dépasse largement 3 000, seuil auquel le défaut de la bibliothèque échouait.

   120 s couvre donc de l'ordre de 55 000 écritures PAR COMPTE. Ce n'est pas une
   valeur « large par prudence » : c'est le plafond assumé au-delà duquel la
   route refuse PROPREMENT — mesuré aussi (budget abaissé le temps de l'essai) :
   HTTP 503, rien n'est supprimé, les soldes ne bougent pas, les deux chaînes
   restent intactes, et le conseiller lit une phrase qui le lui dit. Le
   contrepoids est que les deux comptes touchés restent verrouillés pendant ce
   temps — acceptable pour un acte d'administration rare et délibéré,
   inacceptable sur un chemin client.

   maxWait : 10 s d'attente pour OBTENIR une connexion du pool avant de renoncer,
   au lieu des 2 s par défaut — sous charge, échouer faute de connexion libre
   n'apprend rien au conseiller.
   ═══════════════════════════════════════════════════════════════════════════ */
const BUDGET_TRANSACTION = { timeout: 120_000, maxWait: 10_000 } as const;

/** Refus PORTÉ PAR LA ROUTE : message lisible + code HTTP. */
class SuppressionRefusee extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "SuppressionRefusee";
  }
}

const REFUS_ETAT =
  "Seul un virement EXÉCUTÉ peut être supprimé par ce bouton. Un virement en attente, " +
  "bloqué, rejeté ou annulé n'a produit aucune écriture : il se traite avec « Rejeter » " +
  "ou « Annuler », qui laissent au client une ligne d'information expliquant la décision.";

const REFUS_ETAT_CHANGE =
  "L'état de ce virement a changé pendant l'opération. Rien n'a été supprimé. Rechargez la file.";

/* Même doctrine que REFUS_COMPTE_CLOTURE (routes/admin.ts) : une écriture ne se
   porte plus sur un compte clos. Ici les deux sens sont fautifs — retirer un débit
   rendrait à un compte mort de l'argent que son titulaire ne peut plus faire sortir,
   retirer un crédit l'y mettrait à découvert sans qu'il puisse le combler. */
const REFUS_COMPTE_CLOTURE_SUPPRESSION =
  "Un des comptes touchés est clôturé : la suppression y déplacerait le solde. " +
  "La clôture a exigé un solde nul ; y rendre de l'argent le rendrait inutilisable, " +
  "et l'y retirer mettrait à découvert un compte que son titulaire ne peut plus alimenter.";

/** Solde d'un compte tel qu'il sera APRÈS le retrait, et ce qui s'y joue. */
interface CompteImpacte {
  role: "EMETTEUR" | "DESTINATAIRE";
  accountId: string;
  accountNumber: string;
  iban: string | null;
  currency: string;
  status: string;
  titulaire: string;
  userId: string;
  soldeAvant: string;
  soldeApres: string;
  variation: string;
  ecritures: ReturnType<typeof ledgerSnapshot>[];
}

interface ImpactSuppression {
  transferId: string;
  reference: string;
  kind: string;
  status: string;
  amount: string;
  currency: string;
  requestedAt: string;
  executedAt: string | null;
  beneficiaryName: string | null;
  comptes: CompteImpacte[];
  nombreEcritures: number;
  supprimable: boolean;
  refus: string | null;
}

/** Cumul d'une chaîne, écritures exclues retirées. Même arithmétique que
    recomputeAccountChain : CRÉDIT ajoute, DÉBIT retranche, depuis l'origine. */
function cumul(
  entries: { id: string; type: string; amount: Prisma.Decimal }[],
  exclus: Set<string>
): Prisma.Decimal {
  let running = new Prisma.Decimal(0);
  for (const e of entries) {
    if (exclus.has(e.id)) continue;
    running = e.type === "CREDIT" ? running.plus(e.amount) : running.minus(e.amount);
  }
  return running;
}

function signe(d: Prisma.Decimal): string {
  return (d.isNegative() ? "" : "+") + d.toString();
}

/**
 * Calcule l'impact d'une suppression SANS RIEN MODIFIER.
 *
 * Le solde après n'est PAS déduit d'un « solde ± montant » : on rejoue le cumul
 * réel des écritures restantes, exactement comme le fera recomputeAccountChain.
 * C'est la seule façon d'annoncer au conseiller le chiffre qu'il obtiendra
 * vraiment, y compris sur un compte dont la chaîne aurait déjà dérivé.
 *
 * `tx` : passé par la suppression pour recalculer l'impact SOUS VERROU, à
 * l'instant d'agir. Sans lui, l'impact est une lecture d'information.
 */
async function calculerImpact(
  transferId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma
): Promise<ImpactSuppression | null> {
  const t = await client.transfer.findUnique({ where: { id: transferId } });
  if (!t) return null;

  const ecritures = await client.ledgerEntry.findMany({
    where: { transferId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  /* Les comptes touchés se déduisent des ÉCRITURES, pas seulement de
     from/toAccountId : c'est l'écriture qui porte l'argent, et c'est elle qu'il
     faut retirer. from/to sont ajoutés pour que les deux comptes soient annoncés
     même dans le cas dégradé d'un virement exécuté sans écriture. */
  const ids = [
    ...new Set([
      ...ecritures.map((e) => e.accountId),
      ...(t.fromAccountId ? [t.fromAccountId] : []),
      ...(t.toAccountId && t.kind === "INTERNAL" ? [t.toAccountId] : []),
    ]),
  ];

  const comptes: CompteImpacte[] = [];
  const refus: string[] = [];

  for (const accountId of ids) {
    const compte = await client.account.findUnique({
      where: { id: accountId },
      include: { user: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (!compte) continue;

    const toutes = await client.ledgerEntry.findMany({
      where: { accountId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, type: true, amount: true },
    });
    const aRetirer = ecritures.filter((e) => e.accountId === accountId);
    const exclus = new Set(aRetirer.map((e) => e.id));
    const apres = cumul(toutes, exclus);

    if (compte.status === "CLOSED") refus.push(REFUS_COMPTE_CLOTURE_SUPPRESSION);
    if (apres.isNegative()) {
      /* RÈGLE : un solde ne devient pas négatif par l'effet d'une suppression.
         recomputeAccountChain lèverait NegativeBalanceError et annulerait tout,
         mais TROP TARD pour prévenir qui que ce soit : le conseiller aurait déjà
         cliqué. On le dit AVANT, avec le chiffre. */
      refus.push(
        `Retirer ce virement ferait passer le compte ${compte.accountNumber} de ` +
          `${montantLisible(compte.balance, compte.currency)} à ` +
          `${montantLisible(apres, compte.currency)}, c'est-à-dire à découvert. ` +
          `Ce compte a déjà redépensé ce qu'il a reçu : les écritures postérieures ` +
          `devraient être corrigées d'abord.`
      );
    }

    comptes.push({
      role: accountId === t.fromAccountId ? "EMETTEUR" : "DESTINATAIRE",
      accountId: compte.id,
      accountNumber: compte.accountNumber,
      iban: compte.iban,
      currency: compte.currency,
      status: compte.status,
      titulaire: `${compte.user.firstName} ${compte.user.lastName}`,
      userId: compte.user.id,
      soldeAvant: compte.balance.toString(),
      soldeApres: apres.toString(),
      variation: signe(apres.minus(compte.balance)),
      ecritures: aRetirer.map(ledgerSnapshot),
    });
  }

  // L'émetteur d'abord : c'est l'ordre dans lequel le conseiller lit le dossier.
  comptes.sort((a, b) => (a.role === b.role ? 0 : a.role === "EMETTEUR" ? -1 : 1));

  if (t.status !== "COMPLETED") refus.unshift(REFUS_ETAT);

  return {
    transferId: t.id,
    reference: referenceVirement(t),
    kind: t.kind,
    status: t.status,
    amount: t.amount.toString(),
    currency: t.currency,
    requestedAt: t.requestedAt.toISOString(),
    // 4 virements internes anciens ont completedAt = null (héritage de la route
    // /approve supprimée) : on se replie sur decidedAt plutôt que de ne rien dire.
    executedAt: (t.completedAt ?? t.decidedAt)?.toISOString() ?? null,
    beneficiaryName: t.beneficiaryName,
    comptes,
    nombreEcritures: ecritures.length,
    supprimable: refus.length === 0,
    refus: refus.length ? refus.join(" ") : null,
  };
}

export async function adminTransferDeletionRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  /**
   * IMPACT CHIFFRÉ — lecture pure, aucune écriture.
   * L'écran l'appelle AVANT d'ouvrir la fenêtre de confirmation, et n'affiche
   * jamais de chiffre qu'il aurait calculé lui-même : l'addition se fait ici,
   * sur la chaîne réelle.
   */
  app.get("/api/admin/transfers/:id/deletion-impact", async (request, reply) => {
    const { id } = request.params as { id: string };
    const impact = await calculerImpact(id);
    if (!impact) return reply.code(404).send({ error: "Virement introuvable" });
    return reply.send(impact);
  });

  /**
   * SUPPRESSION. Voir l'encadré en tête de fichier pour l'ordre des ordres SQL,
   * qui n'est pas négociable, et pour ce que la banque perd ici.
   */
  app.post("/api/admin/transfers/:id/delete", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = suppressionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "Motif invalide" });
    }
    const motif = parsed.data.reason;

    const auteur = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { id: true, name: true },
    });

    let impactApplique: ImpactSuppression;
    let justificatif: string | null;

    try {
      const resultat = await prisma.$transaction(async (tx) => {
        // ── 1. Le dossier, tel qu'il est, AVANT d'y toucher.
        const t = await tx.transfer.findUnique({
          where: { id },
          include: {
            beneficiary: true,
            decidedBy: { select: { id: true, name: true } },
          },
        });
        if (!t) throw new SuppressionRefusee(404, "Virement introuvable");
        if (t.status !== "COMPLETED") throw new SuppressionRefusee(409, REFUS_ETAT);

        // ── 2. VERROUS d'abord, dans l'ordre commun du fichier ledger.ts.
        //     Tout ce qui suit — soldes lus, écritures lues, chaînes rejouées —
        //     se déroule sous ces verrous, sans qu'un mouvement concurrent puisse
        //     s'intercaler entre le calcul de l'impact et son application.
        /* MÊME RÈGLE que calculerImpact() : l'émetteur toujours, le destinataire
           SEULEMENT pour un virement interne. Un virement externe qui porterait
           quand même un toAccountId ne crédite personne — le verrouiller puis le
           rejouer ferait refuser la suppression au premier compte dont la chaîne
           serait déjà de travers, pour un compte que l'on ne touche pas. Toute
           écriture trouvée hors de cet ensemble est traitée comme une anomalie
           juste en dessous, et non silencieusement absorbée. */
        const comptesIds = [
          t.fromAccountId,
          ...(t.kind === "INTERNAL" ? [t.toAccountId] : []),
        ].filter((x): x is string => Boolean(x));
        await lockAccounts(tx, comptesIds);

        // ── 3. Les écritures, retrouvées par transferId — JAMAIS par un
        //     rapprochement montant/date, qui confondrait deux virements
        //     identiques du même jour.
        const ecritures = await tx.ledgerEntry.findMany({
          where: { transferId: id },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });

        /* Une écriture posée sur un compte NON verrouillé serait modifiée hors
           verrou : on refuse au lieu de la traiter. Par construction
           (debitAccount/creditAccount), le cas n'existe pas ; s'il apparaît, il
           signale une anomalie qu'un effacement rendrait indétectable. */
        const horsVerrou = ecritures.filter((e) => !comptesIds.includes(e.accountId));
        if (horsVerrou.length) {
          throw new SuppressionRefusee(
            409,
            "Ce virement porte des écritures sur un compte qui n'est ni son émetteur ni son destinataire. " +
              "Suppression refusée : faites examiner le dossier."
          );
        }

        // ── 4. L'impact, RECALCULÉ ici, sous verrou : c'est lui qui fait foi,
        //     pas celui qu'on a montré à l'écran quelques secondes plus tôt.
        const impact = await calculerImpact(id, tx);
        if (!impact) throw new SuppressionRefusee(404, "Virement introuvable");
        if (!impact.supprimable) throw new SuppressionRefusee(409, impact.refus!);

        /* ── 4 bis. LA TRACE, ÉCRITE ICI — AVANT LE POINT DE NON-RETOUR, ET
           DANS LA MÊME TRANSACTION. ────────────────────────────────────────────
           C'est le seul emplacement possible, et il a été payé cher : la trace
           vivait après le commit, hors transaction. Mesuré sur ce serveur — une
           écriture du journal qui échoue (octet nul dans le motif, connexion
           coupée, pool saturé, redémarrage) rendait HTTP 500 au conseiller ALORS
           QUE la ligne Transfer et ses deux écritures étaient déjà détruites et
           les deux soldes déjà déplacés : 1 000 EUR bougés sur deux comptes,
           zéro ligne pour dire pourquoi, par qui, ni quoi. C'est-à-dire très
           exactement « un effacement sans trace », dans la seule fonction du
           produit où la trace EST la mémoire de l'argent.

           Ici, la trace et l'effacement commitent ENSEMBLE : un journal en panne
           ANNULE la suppression. Le pire cas redevient « une trace annulée avec
           la transaction », jamais un effacement muet — le seul arbitrage
           compatible avec « garder toutes les traces ».

           L'archive ne dépend plus de la base : tout ce qu'elle porte a été lu
           aux § 1 (le dossier), § 3 (les écritures) et § 4 (les soldes avant et
           après). Elle est donc entièrement composable à cet instant.

           ▸ CE N'EST PAS UNE CONTRADICTION AVEC routes/clientDocuments.ts, qui
             écrit SA trace hors transaction, entre la ligne et le fichier. Là-bas
             l'acte irréversible est la destruction d'un FICHIER, que nulle
             transaction Postgres ne peut annuler : le mieux atteignable est de
             journaliser avant. Ici tout est en base, donc tout peut être annulé
             ensemble — c'est la MÊME règle (« jamais d'acte irréversible avant sa
             trace »), appliquée au moyen le plus fort dont on dispose.

           entityType = "Transfer" (et non "LedgerEntry") : l'index
           [entityType, entityId] permet de retrouver le dossier par l'identifiant
           du virement, MÊME si la ligne Transfer n'existe plus.

           AUCUN SECRET : ni validationCode, ni codeSubmitted, ni documentPath, ni
           documentOriginalName. Les HORODATAGES du parcours restent : ils
           reconstituent le dossier sans rien livrer. */
        const archive: Record<string, unknown> = {
          version: 1,
          acte: "Suppression définitive d'un virement exécuté et de ses écritures",
          motif,
          administrateur: { id: auteur?.id ?? request.auth!.sub, nom: auteur?.name ?? null },
          virement: {
            id: t.id,
            reference: referenceVirement(t),
            sens: t.kind,
            type: t.kind === "INTERNAL" ? "Virement interne" : "Virement externe",
            statutAvantSuppression: t.status,
            montant: t.amount.toString(),
            devise: t.currency,
            motifDuClient: t.note,
            progression: t.progress,
            demandeLe: t.requestedAt.toISOString(),
            decideLe: t.decidedAt?.toISOString() ?? null,
            executeLe: (t.completedAt ?? t.decidedAt)?.toISOString() ?? null,
            annuleLe: t.cancelledAt?.toISOString() ?? null,
            decidePar: t.decidedBy ? { id: t.decidedBy.id, nom: t.decidedBy.name } : null,
            messageAuClient: t.decisionNote,
            // Parcours de validation : les DATES, jamais les valeurs.
            parcours: {
              codeReclameLe: t.codeRequestedAt?.toISOString() ?? null,
              codeSaisiLe: t.codeSubmittedAt?.toISOString() ?? null,
              codeVerifieLe: t.codeVerifiedAt?.toISOString() ?? null,
              justificatifReclameLe: t.documentRequestedAt?.toISOString() ?? null,
              justificatifRecuLe: t.documentUploadedAt?.toISOString() ?? null,
              justificatifValideLe: t.documentVerifiedAt?.toISOString() ?? null,
              /* Le NOM du fichier reste hors de la trace (c'est un secret, § 3
                 de l'encadré). Mais son SORT, lui, doit s'y lire : sans cette
                 ligne, un justificatif effacé du disque et un justificatif
                 jamais déposé laissent la même trace. */
              justificatifEfface: Boolean(t.documentPath),
            },
            beneficiaire: {
              id: t.beneficiaryId,
              nom: t.beneficiaryName,
              iban: t.beneficiaryIban,
              pays: t.beneficiaryCountry,
              paysNom: nomDuPays(t.beneficiaryCountry),
              canal: t.beneficiaryChannel,
              canalLibelle: libelleCanal(t.beneficiaryChannel),
              bic: t.beneficiaryBic,
              banque: t.beneficiaryBankName,
              numeroTransit: t.beneficiaryTransitNumber,
              numeroInstitution: t.beneficiaryInstitutionNumber,
              numeroAcheminement: t.beneficiaryRoutingNumber,
              compteEtranger: t.beneficiaryForeignAccountNumber,
              libelleCarnet: t.beneficiary?.label ?? null,
            },
            compteEmetteurId: t.fromAccountId,
            compteDestinataireId: t.toAccountId,
          },
          // Les écritures retirées, UNE PAR UNE : montant, sens, date, solde après.
          ecrituresSupprimees: ecritures.map(ledgerSnapshot),
          // Les soldes AVANT et APRÈS, pour CHAQUE compte touché.
          comptes: impact.comptes.map((c) => ({
            role: c.role,
            accountId: c.accountId,
            numeroCompte: c.accountNumber,
            iban: c.iban,
            devise: c.currency,
            titulaire: c.titulaire,
            userId: c.userId,
            soldeAvant: c.soldeAvant,
            soldeApres: c.soldeApres,
            variation: c.variation,
          })),
          avertissement:
            "La ligne Transfer et ses écritures n'existent plus. Cette entrée est la SEULE " +
            "source permettant de reconstituer l'opération.",
        };

        await logAdminAction(
          request.auth!.sub,
          "DELETE_EXECUTED_TRANSFER",
          "Transfer",
          id,
          archive,
          tx
        );

        // ── 5. LES ÉCRITURES D'ABORD. Voir l'encadré, § 5 : la clé étrangère
        //     est ON DELETE SET NULL, supprimer le virement avant elles les
        //     laisserait au grand livre, orphelines et introuvables.
        const retirees = await tx.ledgerEntry.deleteMany({ where: { transferId: id } });
        if (retirees.count !== ecritures.length) {
          throw new SuppressionRefusee(409, REFUS_ETAT_CHANGE);
        }

        // ── 6. LE VIREMENT — revendication et suppression en UN SEUL ordre SQL
        //     conditionnel (même remède qu'aux routes /block, /advance, /hold) :
        //     si son statut a changé depuis la lecture du § 1, aucune ligne n'est
        //     touchée, on lève, et la transaction annule TOUT — y compris les
        //     écritures retirées au § 5.
        const claim = await tx.transfer.deleteMany({
          where: { id, status: "COMPLETED" },
        });
        if (claim.count === 0) throw new SuppressionRefusee(409, REFUS_ETAT_CHANGE);

        // ── 7. LES DEUX CHAÎNES, rejouées par leur seule autorité. Un virement
        //     interne touche DEUX comptes : en oublier un laisserait la moitié
        //     des `balanceAfter` fausses et un solde qui ne somme plus.
        const soldes: Record<string, string> = {};
        for (const accountId of [...comptesIds].sort()) {
          soldes[accountId] = (await recomputeAccountChain(tx, accountId)).toString();
        }

        /* Filet : le chiffre annoncé au conseiller et le chiffre écrit en base
           doivent être le MÊME. S'ils divergent, la simulation du § 4 et
           l'autorité du § 7 ne disent pas la même chose — on annule tout plutôt
           que de laisser passer un solde que personne n'a annoncé. */
        for (const c of impact.comptes) {
          if (soldes[c.accountId] !== undefined && soldes[c.accountId] !== c.soldeApres) {
            throw new SuppressionRefusee(
              500,
              "Écart entre le solde annoncé et le solde recalculé : rien n'a été supprimé."
            );
          }
        }

        return { impact, documentPath: t.documentPath };
      }, BUDGET_TRANSACTION);

      impactApplique = resultat.impact;
      justificatif = resultat.documentPath;
    } catch (err) {
      if (err instanceof SuppressionRefusee) {
        return reply.code(err.code).send({ error: err.message });
      }
      /* Refus MÉTIER porté par l'autorité de la chaîne : son message est écrit
         pour un conseiller (« Cette opération rendrait le solde du compte
         négatif… »), il se rend tel quel. Le § 4 refuse déjà ce cas AVANT
         d'agir ; ce filet couvre la course résiduelle. */
      if (err instanceof NegativeBalanceError) {
        return reply.code(409).send({ error: `${err.message} Rien n'a été supprimé.` });
      }

      /* ⚠️ LE DÉTAIL VA AU JOURNAL DU SERVEUR, PAS À L'ÉCRAN.
         L'ancienne rédaction renvoyait `(err as Error).message` au navigateur :
         mesuré ici même, le back-office affichait le CHEMIN ABSOLU du serveur
         et quatre lignes du code source de lib/ledger.ts. Un conseiller n'y
         apprenait ni ce qui s'est passé, ni quoi faire. */
      request.log.error({ err, transferId: id }, "Suppression d'un virement exécuté : échec");

      /* P2028 = budget de transaction épuisé (Prisma). Le refus est SÛR — la
         transaction a été annulée, rien n'a été supprimé, les deux chaînes sont
         intactes — mais il mérite sa propre phrase : elle seule dit au conseiller
         que le dossier n'est pas fautif, qu'il est trop long. */
      const budgetEpuise =
        err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2028";
      return reply.code(budgetEpuise ? 503 : 500).send({
        error: budgetEpuise
          ? "La suppression n'a pas abouti : le grand livre d'un des comptes touchés est trop long " +
            "pour être rejoué dans le temps imparti. Rien n'a été supprimé, les soldes n'ont pas bougé. " +
            "Signalez ce dossier."
          : "La suppression n'a pas abouti et RIEN n'a été supprimé : ni le virement, ni ses écritures, " +
            "et aucun solde n'a bougé. Réessayez ; si le refus persiste, signalez ce dossier — le détail " +
            "technique est au journal du serveur.",
      });
    }

    /* ── LE JUSTIFICATIF, APRÈS LA TRANSACTION ET DONC APRÈS LA TRACE ────────
       La ligne Transfer portait `documentPath`, SEULE référence au justificatif
       déposé par le client — chiffré au repos dans private-uploads/, et dont le
       nom de stockage est volontairement exclu de la trace (§ 3 de l'encadré :
       aucun secret au journal). Ne pas l'effacer laissait donc sur le serveur
       une pièce personnelle du client (carte d'identité, justificatif de
       domicile) SANS PROPRIÉTAIRE : introuvable, inexportable, impurgeable, et
       qu'aucune demande d'effacement ne pouvait plus atteindre. Mesuré : fichier
       toujours lisible après un HTTP 200, zéro ligne en base le désignant.

       ORDRE VOULU, celui de routes/clientDocuments.ts (l. 735 la trace, l. 743
       le fichier) : le pire cas doit rester « un fichier qui survit », jamais
       « une trace manquante ». Un fs.rm ne s'annule pas avec une transaction.

       L'échec de l'effacement N'EST PAS un échec de la suppression : celle-ci
       est committée et tracée. On le dit au conseiller au lieu de transformer un
       succès en erreur. `deletePrivateDocument` accepte déjà null et un nom
       invalide sans lever — le catch couvre le disque (verrou, permission). */
    let justificatifEfface: boolean | null = justificatif ? false : null;
    if (justificatif) {
      try {
        await deletePrivateDocument(justificatif);
        justificatifEfface = true;
      } catch (err) {
        request.log.error(
          { err, transferId: id },
          "Justificatif d'un virement supprimé : effacement du fichier impossible"
        );
      }
    }

    /* Le message est LU par un conseiller : les montants s'y écrivent comme
       partout ailleurs dans la banque (montantLisible, lib/telegram.ts), et non
       en décimal brut — « 25749.5 » n'est pas une somme d'argent à l'écran. */
    const resume = impactApplique.comptes
      .map(
        (c) =>
          `${c.accountNumber} : ${montantLisible(c.soldeAvant, c.currency)} → ` +
          `${montantLisible(c.soldeApres, c.currency)}`
      )
      .join(" · ");

    /* Le sort du justificatif se DIT, comme le fait clientDocuments.ts. Trois
       cas distincts, trois phrases : pas de pièce, pièce effacée, pièce que le
       disque a refusé de rendre — ce dernier appelant une reprise à la main,
       puisque plus rien en base ne désignera ce fichier. */
    const piece =
      justificatifEfface === null
        ? ""
        : justificatifEfface
          ? " Le justificatif déposé par le client a été effacé du serveur."
          : " ⚠️ Le justificatif déposé par le client N'A PAS PU être effacé du serveur : " +
            "signalez ce dossier à l'exploitant, plus rien en base ne désigne ce fichier.";

    return reply.send({
      message:
        `Virement supprimé, ainsi que ses ${impactApplique.nombreEcritures} écriture(s). ` +
        `Soldes recalculés — ${resume}.${piece} Le dossier complet est consigné au journal d'audit ` +
        `(action DELETE_EXECUTED_TRANSFER) : c'est désormais la seule trace de cette opération. ` +
        `Aucun écran du back-office ne la lit — sa relecture passe par l'exploitant de la base.`,
      impact: impactApplique,
    });
  });
}
