import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma, SECRETS_CLIENT } from "../lib/prisma.js";
import { requireAdmin, requireAdminSudo, hashPassword, verifyPassword } from "../lib/auth.js";
import {
  scopeWhereUser,
  requireClientAccessible,
  bankIdPourFiltrage,
  transfertsDeLaBanque,
} from "../lib/scopeUtilisateurs.js";
import {
  generateAccountNumber,
  generateCardNumber,
  generateCustomerNumber,
  generateCvv,
  formatCustomerNumber,
  normalizeCustomerNumber,
} from "../lib/identifiers.js";
import {
  applyManualAdjustment,
  updateLedgerEntry,
  deleteLedgerEntry,
  recomputeAccountChain,
} from "../lib/ledger.js";
import { lireTaux } from "../lib/fx.js";
import { logAdminAction } from "../lib/audit.js";
import { encryptSecret, decryptSecret, groupPan } from "../lib/crypto.js";
import {
  generateUniqueIban,
  normalizeIban,
  formatIban,
  controlerIban,
  longueurIbanAttendue,
  SUPPORTED_IBAN_COUNTRIES,
} from "../lib/iban.js";
import { nomDuPays } from "../lib/coordonneesBancaires.js";
/**
 * Le MÊME tirage que celui du filet de secours du back-office
 * (POST /api/admin/users/:id/security/login-code/set) : mêmes contrôles de
 * trivialité que ceux imposés à un titulaire qui choisit son code. Voir
 * l'encadré au-dessus de la fonction pour ce que chaque choix achète.
 */
import { engendrerCodeProvisoire } from "../lib/codeSecret.js";
import { getSiteSetting, nomConseillerParDefaut } from "../lib/siteConfig.js";
import { notify, notifyAccountOwner } from "../lib/notifications.js";
import {
  notifierTelegram,
  nomAdmin,
  titulaireDuCompte,
  ibanMasque,
  montantLisible,
  compteMasque,
} from "../lib/telegram.js";
import { notifierParEmail, baseUrlPublique } from "../lib/mailer.js";
import { CURRENCY_CODES } from "../lib/devises.js";

/**
 * Lien vers l'espace client, repris dans tous les e-mails de la banque.
 * Fabriqué à l'appel : PUBLIC_BASE_URL peut changer sans redémarrage.
 */
function lienEspaceClient(): string {
  return `${baseUrlPublique()}/app/login.html`;
}

/**
 * Notification d'ouverture de compte (point 6 du cahier des charges).
 * Regroupée ici pour que TOUT chemin de création de compte côté admin
 * écrive exactement le même message au client.
 */
export async function notifyAccountCreated(
  userId: string,
  accountNumber: string,
  iban: string | null,
  currency: string
) {
  const corps = iban
    ? `Votre compte ${accountNumber} (${currency}) est ouvert. IBAN : ${formatIban(iban)}. ` +
      `Vous pouvez télécharger votre relevé et votre attestation d'IBAN depuis votre espace.`
    : `Votre compte ${accountNumber} (${currency}) est ouvert. Son IBAN vous sera communiqué par votre conseiller.`;
  // /app/accounts.html n'existe pas : c'est le tableau de bord qui liste les comptes.
  await notify(userId, "ACCOUNT_CREATED", "Votre compte est ouvert", corps, "/app/dashboard.html");
}

/* ═══════════════════════════════════════════════════════════════════════════
   UN COMPTE CLÔTURÉ NE SE MODIFIE PLUS — UN SEUL TEXTE, PLUSIEURS ROUTES

   POST /api/admin/accounts/:id/adjustment portait ce refus tout seul. Quatre
   routes voisines, écrites avant la clôture, ne le portaient pas — et le trou
   était réel, mesuré :
     · POST et DELETE /api/admin/accounts/:id/iban : un IBAN neuf et @unique
       était consommé par un compte mort, et le retrait libérait un IBAN que le
       titulaire avait déjà communiqué à des tiers, réattribuable à un autre ;
     · PUT /api/admin/accounts/:id/currency : l'étiquette de devise d'un compte
       clos changeait encore ;
     · PUT et DELETE /api/admin/ledger/:entryId : les plus graves. Ces deux-là
       RECALCULENT ET RÉÉCRIVENT Account.balance (lib/ledger.ts). Sur un compte
       dont la clôture avait précisément exigé un solde NUL, une correction
       d'historique y remettait de l'argent — mesuré : solde 0 → 160 sur un
       compte CLOSED — et cet argent n'avait plus AUCUNE sortie : le titulaire
       ne peut plus se connecter, aucun virement ne part d'un compte non ACTIVE,
       /adjustment répond 409, et aucune route ne rouvre un compte.

   Le contrôle est dans la ROUTE, jamais seulement dans l'écran : c'est la règle
   posée par routes/closure.ts pour ses trois gardes d'origine.

   ⚠️ Ce refus n'est pas un « on verra plus tard » : corriger l'historique d'un
   compte clos reste possible, mais cela doit passer par une décision explicite
   — rouvrir, corriger, refermer — et non par le même bouton que sur un compte
   vivant. Rien n'est détruit par la clôture, la correction reste donc faisable.
   ═══════════════════════════════════════════════════════════════════════════ */
const REFUS_COMPTE_CLOTURE =
  "Ce compte est clôturé : aucune écriture ne peut plus y être portée. " +
  "Un ajustement y remettrait un solde que son titulaire ne peut plus utiliser.";

const REFUS_COMPTE_CLOTURE_COORDONNEES =
  "Ce compte est clôturé : ses coordonnées ne se modifient plus. " +
  "Son IBAN reste attaché au dossier — le libérer le rendrait attribuable à un " +
  "autre client alors que le titulaire l'a communiqué à des tiers.";

const reasonSchema = z.object({ reason: z.string().min(1).max(280) });

/* Motif d'un geste qui REND un accès — distinct de `reasonSchema` ci-dessus,
   qui accepte un seul caractère. `min(5)` volontairement, comme les filets de
   routes/adminSecurity.ts : une raison d'un caractère n'est pas une raison, et
   c'est cette ligne qu'un contrôle relira dans un an. */
const motifSchema = z.object({ reason: z.string().trim().min(5).max(280) });

const adminPasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z
    .string()
    .min(10, "Le mot de passe administrateur doit faire au moins 10 caractères"),
});

/* ═══════════════════════════════════════════════════════════════════════════
   NOM D'AFFICHAGE D'UN ADMINISTRATEUR — CE QUE LE CLIENT LIT DE SA BANQUE

   AdminUser.name n'est pas une étiquette interne : routes/messages.ts le recopie
   dans Message.senderName à chaque réponse, et Message.senderName est FIGÉ à
   l'envoi (schema.prisma). C'est donc ce nom, tel qu'il est au moment du clic
   sur « Envoyer », que le titulaire lit au-dessus de la bulle — pour toujours.

   Ce que la validation doit garantir, dans l'ordre :
     · un nom NON VIDE. `name` est NOT NULL en base ; une chaîne blanche
       passerait le typage et ferait retomber la messagerie sur son repli
       (`auteur?.name?.trim() || auteur?.email`), c'est-à-dire l'ADRESSE E-MAIL
       INTERNE de l'employé, affichée au client. Le min(2) ferme ça.
     · une seule LIGNE. Ce nom voyage aussi dans un e-mail (variable
       {{conseiller}}) : un retour chariot ou une tabulation n'y a rien à faire,
       et les espaces multiples ne sont qu'une coquille. On normalise plutôt que
       de refuser — un conseiller n'a pas à décoder un message d'erreur sur un
       double espace.
     · les caractères de contrôle retirés. Ils ne s'affichent pas, ne se
       corrigent pas à l'œil, et polluent une trace qu'on relira des mois plus
       tard.
   Pas d'échappement HTML ici : les trois frontends posent ce nom en textContent
   (règle F du projet). Échapper en base rendrait « Dupont &amp; Fils » visible
   tel quel dans la messagerie.
   ═══════════════════════════════════════════════════════════════════════════ */
const NOM_ADMIN_MAX = 60;
const adminNameSchema = z.object({
  name: z
    .string({
      required_error: "Le nom affiché est obligatoire.",
      invalid_type_error: "Le nom affiché doit être du texte.",
    })
    .transform((valeur) =>
      valeur
        // Caractères de contrôle (retour chariot, tabulation, DEL) → espace,
        // puis les espaces répétés ramenés à un seul.
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .refine((valeur) => valeur.length >= 2, "Le nom affiché doit faire au moins 2 caractères")
    .refine(
      (valeur) => valeur.length <= NOM_ADMIN_MAX,
      `Le nom affiché ne peut pas dépasser ${NOM_ADMIN_MAX} caractères`
    ),
});
const adjustmentSchema = z.object({
  amount: z.number().refine((n) => n !== 0, "Le montant ne peut pas être nul"),
  reason: z.string().min(1).max(280),
});

/** IBAN : soit généré par la banque, soit saisi à la main (et alors vérifié mod-97). */
const ibanSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("generate") }),
  z.object({ mode: z.literal("manual"), iban: z.string().min(10).max(42) }),
]);

const currencySchema = z.object({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => CURRENCY_CODES.includes(c), "Devise non prise en charge"),
});

/**
 * Montant d'écriture : jamais un flottant JS côté base. On accepte un nombre ou
 * une chaîne côté transport, mais on convertit immédiatement en Prisma.Decimal.
 */
const decimalAmount = z.union([z.number(), z.string()]).transform((value, ctx) => {
  let decimal: Prisma.Decimal;
  try {
    decimal = new Prisma.Decimal(value);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Montant invalide" });
    return z.NEVER;
  }
  if (!decimal.isFinite() || decimal.lessThanOrEqualTo(0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Le montant doit être strictement positif",
    });
    return z.NEVER;
  }
  return decimal;
});

const ledgerEditSchema = z
  .object({
    type: z.enum(["DEBIT", "CREDIT"]).optional(),
    amount: decimalAmount.optional(),
    note: z.string().max(280).nullable().optional(),
    createdAt: z.coerce.date().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: "Aucune modification fournie",
  });

/**
 * GAMMES DE CARTE. Liste FERMÉE, et c'est délibéré : la valeur voyage jusqu'au
 * navigateur du client où elle sert à composer un nom de classe CSS
 * (`bank-card--gold`). Une chaîne libre y ouvrirait une injection de classe ;
 * le client refait d'ailleurs le même contrôle de son côté.
 *
 * Une gamme est purement DÉCORATIVE : aucun plafond, aucun privilège, aucune
 * tarification ne s'y rattache, et la changer ne touche aucun montant.
 */
export const CARD_TIERS = ["STANDARD", "GOLD", "PREMIUM", "BLACK"] as const;

/**
 * FORMAT DE LA CARTE. Liste FERMÉE, exactement pour les mêmes raisons que
 * CARD_TIERS ci-dessus : la valeur voyage jusqu'au navigateur du client où elle
 * sert à composer un nom de classe CSS (`bank-card--physical`), et une chaîne
 * libre y ouvrirait une injection de classe.
 *
 * MAIS, contrairement à la gamme, le format n'est PAS décoratif : il dit au
 * titulaire ce qu'il tient — ou ne tient pas — en main. C'est pour cela qu'il
 * est écrit EN TOUTES LETTRES dans l'espace client, et pas seulement suggéré
 * par un visuel.
 *
 * Il ne change en revanche ni plafond, ni privilège, ni tarif, et ne touche
 * aucun montant : basculer une carte de virtuelle à physique n'écrit rien au
 * grand livre.
 */
export const CARD_FORMATS = ["VIRTUAL", "PHYSICAL"] as const;

/** Intitulé du format tel qu'il est écrit au client dans un courrier. */
export function libelleFormatCarte(format: string | null | undefined): string {
  return format === "PHYSICAL" ? "physique" : "virtuelle";
}

const cardEditSchema = z
  .object({
    holderName: z.string().trim().min(2).max(60).optional(),
    /// Gamme (couleur) de la carte.
    tier: z.enum(CARD_TIERS).optional(),
    /// Format : carte virtuelle (défaut) ou carte physique.
    format: z.enum(CARD_FORMATS).optional(),
    /**
     * Date de la DEMANDE, réécrite à la main par l'administrateur pour
     * corriger un dossier saisi en retard. Bornée au passé : une carte
     * demandée « demain » afficherait une incohérence au client, qui voit
     * cette date sur son espace. L'ancienne valeur part au journal d'audit.
     */
    requestedAt: z.coerce
      .date()
      .refine((d) => !Number.isNaN(d.getTime()), "Date de demande invalide")
      .refine((d) => d.getTime() <= Date.now(), "La date de demande ne peut pas être dans le futur")
      .refine((d) => d.getFullYear() >= 2000, "Date de demande invalide (antérieure à 2000)")
      .optional(),
    expiryMonth: z.number().int().min(1).max(12).optional(),
    expiryYear: z
      .number()
      .int()
      .min(new Date().getFullYear())
      .max(new Date().getFullYear() + 20)
      .optional(),
    /// Numéro et CVV saisis à la main par l'admin : rechiffrés, jamais stockés en clair.
    cardNumber: z
      .string()
      .transform((v) => v.replace(/[\s-]/g, ""))
      .refine((v) => /^[0-9]{12,19}$/.test(v), "Numéro de carte invalide (12 à 19 chiffres)")
      .optional(),
    cvv: z
      .string()
      .refine((v) => /^[0-9]{3,4}$/.test(v), "CVV invalide (3 ou 4 chiffres)")
      .optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: "Aucune modification fournie",
  });

/**
 * Sérialise une écriture pour le journal d'audit (Decimal et Date → chaînes).
 * EXPORTÉE : la suppression d'un virement exécuté doit consigner les écritures
 * qu'elle retire dans EXACTEMENT le même format que DELETE /api/admin/ledger/:id,
 * sans quoi deux traces du même acte se reliraient différemment dans un an.
 */
export function ledgerSnapshot(entry: {
  id: string;
  accountId: string;
  transferId: string | null;
  type: string;
  amount: Prisma.Decimal;
  balanceAfter: Prisma.Decimal;
  note: string | null;
  createdAt: Date;
}) {
  return {
    id: entry.id,
    accountId: entry.accountId,
    transferId: entry.transferId,
    type: entry.type,
    amount: entry.amount.toString(),
    balanceAfter: entry.balanceAfter.toString(),
    note: entry.note,
    createdAt: entry.createdAt.toISOString(),
  };
}

/**
 * ROUTES SENSIBLES qui exigent une revérification 2FA (sudo-token) EN
 * PLUS de la session admin : crédit/débit manuel, suspension, blocage,
 * rejet (= suppression douce). On liste ici les patterns Fastify (tels
 * qu'écrits dans `app.post(...)`) ; le hook ci-dessous compare au
 * `routeOptions.url` qui garde ces mêmes placeholders (`:id`), non
 * remplacés par la valeur réelle — donc pas d'injection possible via
 * l'URL cliente.
 *
 * Dossier-cadre : la 2FA admin est OPT-IN (voir schema.prisma). Pour un
 * admin qui n'a pas activé la 2FA, requireAdminSudo retourne sans
 * bloquer : la liste ne change rien à son comportement.
 */
const ROUTES_ADMIN_SENSIBLES = new Set([
  "/api/admin/users/:id/suspend",
  "/api/admin/users/:id/reactivate",
  "/api/admin/users/:id/reject",
  "/api/admin/accounts/:id/adjustment",
  "/api/admin/accounts/:id/toggle-block",
]);

export async function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);
  app.addHook("preHandler", async (request, reply) => {
    const url = request.routeOptions?.url;
    if (url && ROUTES_ADMIN_SENSIBLES.has(url)) {
      await requireAdminSudo(request, reply);
    }
  });

  // ── KPI ────────────────────────────────────────────────
  // ── Compte administrateur ──────────────────────────────
  /**
   * Changement du mot de passe de l'administrateur connecté.
   *
   * Indispensable au déploiement : le premier admin est créé par le seed avec un
   * mot de passe issu d'une variable d'environnement, qui traîne donc dans la
   * configuration de l'hébergeur. Sans cet écran, la consigne « changez-le après
   * la première connexion » est irréalisable.
   */
  app.put("/api/admin/profile/password", async (request, reply) => {
    const parsed = adminPasswordSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { currentPassword, newPassword } = parsed.data;

    const admin = await prisma.adminUser.findUnique({ where: { id: request.auth!.sub } });
    if (!admin) return reply.code(401).send({ error: "Session invalide, reconnectez-vous." });

    if (!(await verifyPassword(currentPassword, admin.passwordHash))) {
      await logAdminAction(admin.id, "ADMIN_PASSWORD_CHANGE_FAILED", "AdminUser", admin.id);
      return reply.code(400).send({ error: "Mot de passe actuel incorrect." });
    }
    if (await verifyPassword(newPassword, admin.passwordHash)) {
      return reply
        .code(400)
        .send({ error: "Le nouveau mot de passe doit être différent de l'actuel." });
    }

    await prisma.adminUser.update({
      where: { id: admin.id },
      data: { passwordHash: await hashPassword(newPassword) },
    });
    await logAdminAction(admin.id, "ADMIN_PASSWORD_CHANGED", "AdminUser", admin.id);

    return reply.send({
      message:
        "Mot de passe modifié. Les sessions administrateur déjà ouvertes restent valides jusqu'à leur expiration.",
    });
  });

  /**
   * Identité de l'administrateur connecté, telle qu'elle est EN BASE.
   *
   * Pourquoi cette lecture existe alors que le back-office affiche déjà un nom :
   * ce nom vient de localStorage (`ek_admin_user`), figé à la connexion. Il
   * survit des heures à un renommage fait ailleurs — autre poste, autre
   * navigateur — et l'écran mentirait sur ce que les clients lisent réellement.
   * La fiche de session interroge donc la base à son ouverture.
   *
   * `suggestion` : « Conseiller <marque> », recomposé depuis SiteSetting à
   * chaque appel. Il n'est pas appliqué d'office (voir lib/siteConfig.ts) —
   * l'écran s'en sert pour proposer le libellé et pour SIGNALER l'écart quand la
   * banque a changé de marque sans que personne ne se soit renommé. C'est ce qui
   * évite de recopier le nom de la banque dans le JavaScript du back-office.
   */
  app.get("/api/admin/profile", async (request, reply) => {
    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { id: true, email: true, name: true, role: true },
    });
    if (!admin) return reply.code(401).send({ error: "Session invalide, reconnectez-vous." });

    return reply.send({ admin, suggestion: await nomConseillerParDefaut() });
  });

  /**
   * Renommage de l'administrateur connecté — le nom que les CLIENTS lisent.
   *
   * POURQUOI CETTE ROUTE EXISTE. Le nom du compte initial était posé par le seed
   * (SEED_ADMIN_NAME) et le seed est idempotent : il sort en amont dès que
   * l'e-mail existe, donc changer la variable d'environnement ne renomme JAMAIS
   * un compte déjà créé. Sur toute installation déjà en service — c'est-à-dire
   * toutes celles qui ont des clients — le nom était gravé, sans aucun écran
   * pour le corriger. Les clients continuaient de se voir répondre par
   * « Administrateur OpenBanking » : le vocabulaire interne de la banque, et le
   * nom d'une marque parfois abandonnée depuis.
   *
   * PÉRIMÈTRE : SOI-MÊME, jamais un collègue. Même raison que
   * /profile/password : un administrateur qui renomme un autre administrateur
   * modifie la signature sous laquelle ce dernier a déjà écrit à des clients, et
   * sous laquelle il écrira demain. Tant qu'il n'existe pas d'écran de gestion
   * des comptes administrateurs (avec ses propres garde-fous), on ne l'ouvre pas
   * par la petite porte du profil.
   *
   * CE QUE CE RENOMMAGE NE FAIT PAS, et c'est volontaire : il ne réécrit AUCUN
   * message déjà parti. Message.senderName est figé à l'envoi (schema.prisma) —
   * une conversation bancaire est une trace, et repeindre a posteriori le nom de
   * l'expéditeur sur des messages déjà lus reviendrait à retoucher cette trace.
   * Le client verra donc l'ancien nom au-dessus des anciennes bulles et le
   * nouveau au-dessus des suivantes. L'écran le dit au conseiller avant qu'il ne
   * valide, plutôt que de le lui faire découvrir.
   *
   * Pas de mot de passe demandé : contrairement au changement de mot de passe,
   * ce geste ne prend pas le contrôle du compte et ne verrouille personne
   * dehors. La trace (AuditLog, avant → après) est le contrôle proportionné.
   */
  app.put("/api/admin/profile/name", async (request, reply) => {
    const parsed = adminNameSchema.safeParse(request.body);
    /* Erreur rendue en CHAÎNE, pas en `flatten()`. Le flatten range le message
       sous `fieldErrors.name`, là où le back-office ne lit que `formErrors[0]`
       puis `error` : le conseiller récoltait « [object Object] » au lieu de la
       phrase qui lui dit quoi corriger. */
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: parsed.error.issues[0]?.message ?? "Nom affiché invalide." });
    }
    const { name } = parsed.data;

    const admin = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { id: true, email: true, name: true, role: true },
    });
    if (!admin) return reply.code(401).send({ error: "Session invalide, reconnectez-vous." });

    // Aucun changement : on ne pose pas une ligne d'audit pour un clic à vide.
    if (admin.name === name) {
      return reply.send({ admin, message: "Ce nom est déjà celui de votre compte." });
    }

    const misAJour = await prisma.adminUser.update({
      where: { id: admin.id },
      data: { name },
      select: { id: true, email: true, name: true, role: true },
    });
    await logAdminAction(admin.id, "ADMIN_NAME_CHANGED", "AdminUser", admin.id, {
      avant: admin.name,
      apres: misAJour.name,
    });

    return reply.send({
      admin: misAJour,
      message:
        "Nom modifié. Vos prochaines réponses dans la messagerie partiront sous ce nom ; " +
        "les messages déjà envoyés gardent celui sous lequel ils sont partis.",
    });
  });

  app.get("/api/admin/kpi", async (request) => {
    /* Scope par banque : un admin affilié ne voit que les compteurs de
       ses clients. SUPERADMIN et admin non affilié voient tout. Les
       entités « dérivées » (transferts, cartes) se restreignent par
       la chaîne de FK vers User.bankId. */
    const bankId = await bankIdPourFiltrage(request);
    const whereUser = bankId ? { bankId } : {};
    const whereTransfertUser = bankId ? transfertsDeLaBanque(bankId) : {};
    const whereCarteUser = bankId ? { account: { user: { bankId } } } : {};
    const whereCompte = bankId ? { user: { bankId } } : {};

    const [pendingUsers, pendingTransfers, pendingCards, activeUsers, accounts] = await Promise.all(
      [
        prisma.user.count({ where: { ...whereUser, status: "PENDING" } }),
        prisma.transfer.count({ where: { ...whereTransfertUser, status: "PENDING" } }),
        prisma.card.count({ where: { ...whereCarteUser, status: "PENDING" } }),
        prisma.user.count({ where: { ...whereUser, status: "ACTIVE" } }),
        prisma.account.findMany({
          where: whereCompte,
          select: { balance: true, currency: true },
        }),
      ]
    );

    const balanceByCurrency: Record<string, string> = {};
    for (const acc of accounts) {
      const current = new Prisma.Decimal(balanceByCurrency[acc.currency] ?? 0);
      balanceByCurrency[acc.currency] = current.plus(acc.balance).toString();
    }

    return { pendingUsers, pendingTransfers, pendingCards, activeUsers, balanceByCurrency };
  });

  // ── Clients ────────────────────────────────────────────
  /**
   * Liste des clients. `customerNumber` sort déjà (il n'est pas un secret, donc
   * pas dans SECRETS_CLIENT) ; on y joint sa forme lisible, celle qu'un conseiller
   * dicte au téléphone à un client qui a perdu son identifiant de connexion.
   *
   * `numero` (optionnel) : recherche par numéro client, espaces et tirets tolérés.
   * C'est la requête d'un conseiller qui a le client au bout du fil.
   */
  app.get("/api/admin/users", async (request) => {
    const { status, numero } = request.query as { status?: string; numero?: string };

    const customerNumber = normalizeCustomerNumber(numero);
    // Numéro fourni mais illisible : on rend une liste vide plutôt que la banque
    // entière — un filtre qui ne filtre pas est pire qu'un résultat vide.
    if (typeof numero === "string" && numero.trim() !== "" && !customerNumber) return [];

    /* Restriction par banque pour l'admin affilié. SUPERADMIN et admin
       non affilié obtiennent un objet vide (= pas de restriction). */
    const scope = await scopeWhereUser(request);

    const users = await prisma.user.findMany({
      where: {
        ...scope,
        ...(status ? { status: status as never } : {}),
        ...(customerNumber ? { customerNumber } : {}),
      },
      omit: SECRETS_CLIENT,
      include: { accounts: true, bank: { select: { id: true, slug: true, name: true } } },
      orderBy: { createdAt: "desc" },
    });
    return users.map((user) => ({
      ...user,
      customerNumberFormate: formatCustomerNumber(user.customerNumber),
    }));
  });

  app.get("/api/admin/users/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    /* Protection d'accès : 404 explicite si l'admin affilié X tape l'URL
       d'un client de la banque Y. On ne dévoile pas l'existence. */
    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return;

    const user = await prisma.user.findUnique({
      where: { id },
      omit: SECRETS_CLIENT,
      include: {
        bank: { select: { id: true, slug: true, name: true } },
        accounts: {
          include: {
            cards: {
              select: {
                id: true,
                last4: true,
                expiryMonth: true,
                expiryYear: true,
                status: true,
                requestedAt: true,
              },
            },
          },
        },
      },
    });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    // Fiche client : le numéro de connexion, brut et formaté. C'est ici que le
    // conseiller le relit pour le redonner à un client qui l'a égaré.
    return { ...user, customerNumberFormate: formatCustomerNumber(user.customerNumber) };
  });

  /**
   * RÉARMEMENT DE LA DOUBLE AUTHENTIFICATION — il vit désormais dans
   * routes/adminSecurity.ts, sous /api/admin/users/:id/security/2fa/reset.
   *
   * L'ancienne route qui se trouvait ici a été RETIRÉE : elle était strictement
   * plus faible que celle qui l'a remplacée. Elle n'exigeait aucun motif écrit,
   * n'incrémentait pas tokenVersion — les sessions ouvertes survivaient au
   * réarmement, y compris celle de l'intrus qui motive précisément l'appel du
   * client —, écrivait la même action « CLIENT_2FA_RESET » sans meta (donc
   * indiscernable d'un réarmement motivé lors d'un contrôle), n'était visée par
   * aucune règle de lib/authRateLimit.ts, et annonçait au client un compte
   * « joignable au seul mot de passe » devenu FAUX depuis que le second facteur
   * est obligatoire (le titulaire repasse par l'enrôlement forcé).
   */

  /* ═════════════════════════════════════════════════════════════════════════
     APPROBATION D'UN DOSSIER — C'EST ELLE QUI FABRIQUE LES TITULAIRES, DONC
     C'EST ELLE QUI DOIT LEUR REMETTRE UNE PORTE

     ─────────────────────────────────────────────────────────────────────────
     LE DÉFAUT, MESURÉ, ET POURQUOI IL ÉTAIT LE PLUS GRAVE DU CHANTIER

     Le tableau des états d'un titulaire vit au-dessus de
     POST /api/admin/users/:id/security/login-code/set (routes/adminSecurity.ts)
     et c'est LUI qui fait foi. Il n'examinait que des titulaires DÉJÀ
     existants. Il lui manquait la transition qui les FABRIQUE : cette route.

     Elle passait le dossier en ACTIVE, lui attribuait un numéro client, lui
     ouvrait un compte avec IBAN et NOTIFIAIT le titulaire que son espace était
     disponible — sans jamais regarder `loginCodeHash`. Le dossier naissait donc
     directement à la ligne 8 du tableau (« AUCUNE PORTE »), par le geste le plus
     routinier du back-office, et rien à l'écran du conseiller ne le signalait.

     MESURÉ AVANT CORRECTION, sur cette base : `PENDING total: 44 | PENDING sans
     code: 44 | PENDING avec code: 0` — TOUS les dossiers en attente étaient sans
     code (`loginCode` n'est obligatoire qu'à /register, postérieur à ces
     lignes). Reproduction bout en bout : dossier PENDING sans code, puis
     approbation → `200 {"message":"Client approuvé","account":{…"iban":"FR09…"}}`.
     Relecture en base : `{ status: 'ACTIVE', customerNumber: '5699542992',
     loginCodeHash: null }`. Connexion du titulaire tout neuf par /login/keypad
     puis /login/code → `401 "Numéro client ou code incorrect"`. Et dans sa boîte :
     « Votre compte QP5850133767 (EUR) est ouvert. […] depuis votre espace » —
     un espace où il ne pouvait pas entrer.

     ─────────────────────────────────────────────────────────────────────────
     CE QUE FAIT CETTE ROUTE AU TABLEAU DES ÉTATS, DÉSORMAIS

     M = le titulaire connaît un mot de passe utilisable (il en a toujours un :
         `passwordHash` est NOT NULL, et il l'a choisi à l'inscription)
     C = un code à six chiffres est posé (`loginCodeHash` non null)
     F = le second facteur est actif (`totpEnabledAt` non null)

     Un dossier PENDING n'a jamais de second facteur (rien ne peut l'enrôler
     avant l'ouverture) : F est donc ✗ à la sortie de cette route, toujours. Il
     ne reste que deux états d'arrivée possibles, et un seul est acceptable :

       · C ✗ à l'entrée → ligne 2 (M ✓ C ✗ F ✗) : ⛔ ENFERMÉ. C'est ce que la
         route produisait. On pose donc un code provisoire, et le dossier naît
         en ligne 4 (M ✓ C ✓ F ✗) : CODE → enrôlement forcé → session ;
       · C ✓ à l'entrée (dossier ouvert par /register, où le code est
         obligatoire) → ligne 4 déjà : on ne touche à rien, et surtout on
         n'écrase pas le code que le titulaire a choisi lui-même.

     La DISPENSE de second facteur ne change rien à ce raisonnement : dispensé
     ou non, c'est C, et C seul, qui décide si le titulaire entre — un dossier
     dispensé sans code n'a pas plus de porte qu'un autre (routes/auth.ts lit la
     dispense APRÈS le premier facteur, jamais avant). Le second facteur, lui,
     n'est ni posé ni allégé ici.

     LE TEST DE CONTRÔLE, celui à réappliquer à toute modification future — et
     il ne vise plus seulement les routes qui touchent au code, c'est ce qui
     manquait : APRÈS TOUTE ÉCRITURE DE `status: "ACTIVE"` SUR UN User,
         loginCodeHash ≠ null
     doit être vrai. Ici il l'est par construction : l'écriture pose le code dans
     la MÊME transaction que le passage à ACTIVE, les deux ne peuvent pas
     diverger. Cette route est aujourd'hui la SEULE du produit à écrire
     `status: "ACTIVE"` sur un titulaire (il n'existe aucune route de
     réactivation d'un dossier suspendu) ; le jour où une seconde apparaît, elle
     hérite du même contrôle.

     ─────────────────────────────────────────────────────────────────────────
     POURQUOI POSER UN CODE PLUTÔT QUE REFUSER PAR 409

     Refuser l'approbation d'un dossier sans code aurait été honnête, mais aurait
     bloqué le geste le plus courant du back-office derrière une manœuvre que
     rien ne prépare : la fiche « Code de connexion » ne s'ouvre que sur un
     dossier déjà chargé, et un dossier PENDING n'a même pas encore de numéro
     client à ce stade. Poser le code au moment où l'on annonce l'ouverture, c'est
     le dicter dans le même appel téléphonique.

     Le provisoire n'ajoute AUCUNE porte au tableau : il renseigne `loginCodeHash`
     avec une valeur que le titulaire connaît. Les contreparties sont celles,
     déjà éprouvées, de login-code/set — engendré par le serveur et jamais choisi
     par le conseiller, soumis aux mêmes contrôles de trivialité que le code d'un
     titulaire, rendu EXACTEMENT UNE FOIS dans le corps de cette réponse (jamais
     dans AuditLog, jamais dans Telegram, jamais dans l'e-mail, aucun GET ne le
     relit, `Cache-Control: no-store`), `loginCodeSetByAdminAt` posée pour que la
     fiche affiche que ce code est encore celui d'un conseiller, et le titulaire
     NOTIFIÉ et invité à le remplacer.

     PAS de `tokenVersion++`, contrairement à login-code/set : ce dossier était
     PENDING, aucune session n'a jamais pu s'ouvrir sur lui — il n'y a rien à
     chasser, et l'incrémenter ne ferait qu'ajouter une écriture sans effet.

     SI LE TIRAGE ÉCHOUE (inatteignable en pratique, voir la borne dans
     lib/codeSecret.ts), on refuse AVANT toute écriture : rien n'est approuvé,
     aucun compte n'est ouvert, le dossier reste exactement où il était. Mieux
     vaut une approbation à refaire qu'un titulaire ouvert sans porte.
     ═════════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return;
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (user.status !== "PENDING") {
      return reply.code(409).send({ error: "Ce client n'est pas en attente de validation" });
    }

    /* Auto-affiliation : si l'admin qui approuve est lui-même affilié à
       une banque et que le client est encore « non affilié » (bankId
       null), on rattache le client à la banque de l'admin. C'est le
       point d'entrée naturel : « c'est VOUS qui lui ouvrez son dossier,
       il devient DONC client de VOTRE banque ». Cas où on ne touche
       PAS bankId :
         · l'admin approuveur n'a pas de banque (admin « système »)
         · le client avait déjà une bankId (ré-approbation après
           réactivation : ne pas déplacer un client entre banques
           silencieusement) */
    const adminQuiApprouve = await prisma.adminUser.findUnique({
      where: { id: request.auth!.sub },
      select: { bankId: true },
    });
    const bankIdAutoAffilie =
      adminQuiApprouve?.bankId && !user.bankId ? adminQuiApprouve.bankId : null;

    // La devise et le pays d'IBAN viennent des réglages de la banque : le compte
    // créé maintenant prend la devise en vigueur maintenant (jamais rétroactif).
    const setting = await getSiteSetting();
    const accountNumber = await generateAccountNumber();
    const bankIdDuClient = user.bankId ?? bankIdAutoAffilie;
    const banqueDuDossier = bankIdDuClient
      ? await prisma.bank.findUnique({
          where: { id: bankIdDuClient },
          select: { currency: true },
        })
      : null;
    const devise = banqueDuDossier?.currency || setting.defaultCurrency;

    let iban: string | null = null;
    try {
      iban = await generateUniqueIban(setting.ibanCountry);
    } catch (err) {
      // Un IBAN manquant ne doit pas empêcher l'ouverture du compte : l'admin
      // pourra l'attribuer ensuite via POST /api/admin/accounts/:id/iban.
      request.log.warn({ err }, "Génération d'IBAN impossible à l'approbation du client");
    }

    /**
     * FILET : un dossier sans numéro client ne peut PLUS se connecter du tout.
     * L'inscription en attribue un, et la migration en a donné un à toute
     * l'ancienne clientèle — mais une ligne créée autrement (import, correction
     * SQL) passerait à travers. On l'attribue donc ici plutôt que d'ouvrir un
     * compte auquel son titulaire ne pourra jamais accéder.
     */
    const customerNumber = user.customerNumber ?? (await generateCustomerNumber());

    /**
     * LA PORTE DU TITULAIRE, POSÉE ICI OU JAMAIS. Voir l'encadré au-dessus de
     * la route : sans code, ce dossier naîtrait ACTIVE et sans aucun moyen
     * d'entrer.
     *
     * Le numéro passé au tirage est `customerNumber`, celui que le dossier
     * PORTERA — et non `user.customerNumber`, qui vaut souvent null à cet
     * instant : c'est contre le numéro définitif qu'il faut refuser un code qui
     * en recopie une tranche, sinon on poserait un code que l'écran du titulaire
     * lui refuserait s'il tentait de le rechoisir.
     */
    const codeProvisoire = user.loginCodeHash
      ? null
      : engendrerCodeProvisoire({ birthDate: user.birthDate, customerNumber });

    if (!user.loginCodeHash && !codeProvisoire) {
      /* Rien n'a été écrit : le dossier reste PENDING, sans compte et sans
         numéro. Une approbation à refaire vaut mieux qu'un titulaire ouvert
         sans porte. */
      return reply.code(500).send({
        error:
          "Impossible d'engendrer un code de connexion pour ce dossier : l'approbation a été " +
          "interrompue et rien n'a été écrit. Réessayez ; si le refus persiste, signalez-le à " +
          "la maintenance.",
      });
    }

    const [, account] = await prisma.$transaction([
      prisma.user.update({
        where: { id },
        data: {
          status: "ACTIVE",
          customerNumber,
          decidedAt: new Date(),
          decidedById: request.auth!.sub,
          /* Auto-affiliation : décidée plus haut. On ne rattache QUE si
             l'admin a une banque ET que le client n'en avait pas. */
          ...(bankIdAutoAffilie ? { bankId: bankIdAutoAffilie } : {}),
          /**
           * Dans la MÊME transaction que le passage à ACTIVE : les deux ne
           * peuvent pas diverger, et il n'existe aucun instant où ce dossier
           * serait ouvert sans porte. `loginCodeSetByAdminAt` dit à la fiche du
           * back-office que ce code est encore celui d'un conseiller ; elle
           * s'éteint dès que le titulaire choisit le sien (routes/auth.ts).
           */
          ...(codeProvisoire
            ? {
                loginCodeHash: await hashPassword(codeProvisoire),
                loginCodeUpdatedAt: new Date(),
                loginCodeSetByAdminAt: new Date(),
              }
            : {}),
        },
      }),
      prisma.account.create({
        data: {
          userId: id,
          accountNumber,
          type: "CHECKING",
          currency: devise,
          iban,
        },
      }),
    ]);

    await logAdminAction(request.auth!.sub, "APPROVE_USER", "User", id, {
      accountNumber,
      currency: devise,
      iban,
      /**
       * Le FAIT qu'une porte a été posée, jamais le code : AuditLog se relit des
       * mois plus tard, s'exporte et se sauvegarde. Un secret qui y entre n'en
       * sort plus. `false` dit que le dossier arrivait avec son propre code
       * (ouvert par /register) et qu'on n'y a pas touché.
       */
      codeDeConnexionPose: codeProvisoire !== null,
    });

    // Point 6 du cahier des charges : toute création de compte donne lieu à une
    // notification de la banque au client. notify() n'échoue jamais — un message
    // perdu ne doit pas annuler une approbation déjà écrite en base.
    await notifyAccountCreated(id, account.accountNumber, account.iban, account.currency);

    /**
     * SECONDE NOTIFICATION, et seulement quand un code vient d'être posé.
     *
     * Celle d'ouverture de compte, juste au-dessus, invite le titulaire à
     * télécharger ses documents « depuis votre espace ». Sans ce message-ci,
     * elle le renverrait vers un espace dont il ne connaît pas encore la clé —
     * c'est exactement ce que la mesure avant correction montrait.
     *
     * Le code N'Y EST PAS : il se dicte de vive voix, et une notification se
     * relit dans une session… qu'il faut précisément ce code pour ouvrir. Ce
     * message ne sert pas à transmettre le secret, il sert à dire par où l'on
     * entre et à alerter le titulaire si le geste n'est pas de lui.
     */
    if (codeProvisoire) {
      await notify(
        id,
        "SECURITY",
        "Votre code de connexion à 6 chiffres",
        "Un code de connexion à 6 chiffres a été attribué à votre dossier à l'ouverture de votre " +
          "compte ; votre conseiller vous le communique de vive voix. C'est avec lui, et avec " +
          "votre numéro client, que vous ouvrez votre espace — votre mot de passe ne vous connecte " +
          "pas : il vous sert, une fois entré, à modifier votre adresse email, votre code de " +
          "connexion, votre code PIN et votre application d'authentification. Remplacez ce code " +
          "provisoire depuis votre profil dès que possible : le conseiller qui vous l'a dicté le " +
          "connaît. Si vous n'êtes pas à l'origine de cette ouverture, contactez immédiatement " +
          "votre conseiller.",
        "/app/profile.html"
      );
    }

    /**
     * Courrier au CLIENT. Comme notifierTelegram juste en dessous, il n'est PAS
     * attendu : l'approbation est déjà écrite en base, rien de ce qui se passe
     * ici ne peut la remettre en cause ni retenir la réponse HTTP.
     * Les clés passées sont exactement celles du catalogue (lib/mailer.ts) :
     * une clé qui ne correspondrait pas serait remplacée par du VIDE dans le
     * message — le client lirait « IBAN : » suivi de rien.
     */
    notifierParEmail("compte_ouvert", user.email, {
      prenom: user.firstName,
      numeroCompte: account.accountNumber,
      // Le client reçoit son IBAN en entier : c'est SON IBAN, et il en a besoin.
      iban: account.iban ? formatIban(account.iban) : "à attribuer",
      devise: account.currency,
      lienEspace: lienEspaceClient(),
    });

    // Alerte à l'exploitant. L'IBAN n'est jamais transmis en entier.
    notifierTelegram("compte_ouvert", "Client approuvé, compte ouvert", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      // Identifiant de connexion : c'est celui que le conseiller redonne au client.
      { label: "Numéro client", valeur: formatCustomerNumber(customerNumber) ?? customerNumber },
      { label: "Numéro de compte", valeur: compteMasque(account.accountNumber) },
      { label: "Devise", valeur: account.currency },
      { label: "IBAN", valeur: ibanMasque(account.iban) ?? "à attribuer" },
      // Le code provisoire n'est PAS ici : Telegram est un canal tiers, conservé
      // par un serveur qui n'appartient pas à la banque. Seul le FAIT est dit.
      codeProvisoire
        ? "Un code de connexion à 6 chiffres a été attribué à l'ouverture et affiché UNE SEULE " +
          "FOIS au conseiller : c'est avec lui que le titulaire entre, puis son enrôlement au " +
          "second facteur."
        : "Ce dossier arrivait avec le code de connexion choisi par le titulaire à son " +
          "inscription : il n'a pas été touché.",
    ]);

    /* Le secret ne doit ni être mis en cache par un intermédiaire, ni
       réapparaître sur un retour arrière du navigateur du conseiller. */
    reply.header("Cache-Control", "no-store");
    return reply.send({
      message: "Client approuvé",
      account: { ...account, ibanFormate: account.iban ? formatIban(account.iban) : null },
      /**
       * ⚠️ L'UNIQUE APPARITION DE CE SECRET DANS TOUT LE PRODUIT. Aucun GET ne le
       * relit, aucune table ne le porte en clair. S'il est perdu ici, il faut en
       * poser un autre (fiche client → « Attribuer un nouveau code de
       * connexion ») — c'est le prix, et c'est le bon prix.
       * `null` quand le dossier arrivait avec le code choisi par son titulaire :
       * l'écran du conseiller n'a alors rien à dicter.
       */
      codeProvisoire,
      numeroClient: customerNumber,
      numeroClientFormate: formatCustomerNumber(customerNumber) ?? customerNumber,
      messageCode: codeProvisoire
        ? "Dictez ce code au titulaire : c'est avec son numéro client et ces six chiffres qu'il " +
          "ouvre son espace. Il ne sera plus affiché."
        : "Ce client a choisi son code de connexion à l'inscription : rien à lui dicter.",
    });
  });

  app.post("/api/admin/users/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (user.status !== "PENDING") {
      return reply.code(409).send({ error: "Ce client n'est pas en attente de validation" });
    }

    await prisma.user.update({
      where: { id },
      data: { status: "REJECTED", decidedAt: new Date(), decidedById: request.auth!.sub },
    });
    await logAdminAction(request.auth!.sub, "REJECT_USER", "User", id, {
      reason: parsed.data.reason,
    });
    notifierTelegram("compte_ouvert", "Demande d'ouverture de compte REFUSÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Demandeur", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      { label: "Motif", valeur: parsed.data.reason },
    ]);
    return reply.send({ message: "Client rejeté" });
  });

  app.post("/api/admin/users/:id/suspend", async (request, reply) => {
    const { id } = request.params as { id: string };
    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return;
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (user.status !== "ACTIVE") {
      return reply.code(409).send({ error: "Seul un client actif peut être suspendu" });
    }
    await prisma.user.update({ where: { id }, data: { status: "SUSPENDED" } });
    await logAdminAction(request.auth!.sub, "SUSPEND_USER", "User", id);
    notifierTelegram("securite", "Client SUSPENDU", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Email", valeur: user.email },
      "Il ne peut plus se connecter à son espace.",
    ]);
    return reply.send({ message: "Client suspendu" });
  });

  /* ═══════════════════════════════════════════════════════════════════════
     RÉACTIVATION — LE RETOUR QUE LA SUSPENSION N'AVAIT PAS

     `/suspend` ci-dessus ne va que dans un sens : elle refuse tout client qui
     n'est pas ACTIVE. Et `/approve` exige PENDING. Aucune route ne remettait
     donc un SUSPENDED en ACTIVE : une suspension posée par erreur — un clic de
     trop sur la fiche — enfermait le titulaire hors de son argent, et la seule
     issue était d'écrire en base à la main, sans motif et sans trace.

     ── CE QUE CETTE ROUTE REFUSE, ET POURQUOI ──────────────────────────────
     Elle ne touche QU'AUX comptes SUSPENDED.
       · CLOSED est TERMINAL par construction. Le rouvrir ici contournerait la
         clôture — son motif écrit, son exigence de solde nul, sa trace. Le même
         raisonnement que pour `toggle-block` d'un compte clôturé, quelques
         lignes plus bas.
       · PENDING relève de `/approve`, qui ouvre un compte et attribue un IBAN :
         ce n'est pas le même acte, et le faire ici laisserait un client actif
         sans compte.
       · REJECTED est une décision d'entrée en relation, pas un incident.
     Dans ces trois cas on explique et on s'arrête, plutôt que d'écrire un
     statut que personne n'a décidé.

     MOTIF ÉCRIT OBLIGATOIRE. Rendre l'accès à quelqu'un est un acte, pas une
     correction silencieuse : c'est aussi la manœuvre que tenterait quelqu'un
     ayant fait suspendre un compte pour s'y faire ouvrir la porte.

     STATUT ET TRACE DANS LA MÊME TRANSACTION. Écrite après, une panne du
     journal laisserait un accès rendu sans que rien ne dise par qui ni
     pourquoi — exactement le défaut corrigé sur la suppression d'un virement
     exécuté (routes/adminTransferDeletion.ts).

     REVENDICATION CONDITIONNELLE (`updateMany ... where status: SUSPENDED`) et
     non lecture-puis-écriture : deux conseillers sur la même fiche, ou une
     suspension concurrente, ne doivent pas se recouvrir. Ce projet a déjà
     mesuré 25 incohérences sur 25 tours sur un couple de boutons construit
     autrement.
     ═══════════════════════════════════════════════════════════════════════ */
  app.post("/api/admin/users/:id/reactivate", async (request, reply) => {
    const { id } = request.params as { id: string };

    const parsed = motifSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Un motif écrit est obligatoire pour réactiver un client (5 caractères au moins).",
      });
    }
    const motif = parsed.data.reason.trim();

    const acces = await requireClientAccessible(request, reply, id);
    if (!acces) return;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });

    if (user.status === "ACTIVE") {
      return reply.code(409).send({ error: "Ce client est déjà actif." });
    }
    if (user.status !== "SUSPENDED") {
      return reply.code(409).send({
        error:
          user.status === "CLOSED"
            ? "La relation de ce client est clôturée : c'est un état définitif, il ne se rouvre pas depuis cet écran."
            : user.status === "PENDING"
              ? "Ce dossier attend encore son approbation : ouvrez-le depuis la file d'attente."
              : "Ce dossier a été refusé à l'entrée en relation : il ne se réactive pas.",
      });
    }

    await prisma.$transaction(async (tx) => {
      const claim = await tx.user.updateMany({
        where: { id, status: "SUSPENDED" },
        data: { status: "ACTIVE" },
      });
      if (claim.count === 0) {
        throw new Error("Le statut de ce client vient de changer. Rechargez la fiche.");
      }
      await logAdminAction(
        request.auth!.sub,
        "REACTIVATE_USER",
        "User",
        id,
        {
          motif,
          statutAvant: "SUSPENDED",
          statutApres: "ACTIVE",
          client: `${user.firstName} ${user.lastName}`,
          numeroClient: user.customerNumber,
        },
        tx
      );
    });

    /* Le titulaire est prévenu : c'est aussi ce qui l'alerte si le geste ne
       vient pas d'une demande de sa part. Jamais attendu — un incident de
       notification n'annule pas un accès rendu. */
    notify(
      id,
      "SECURITY",
      "Votre accès a été rétabli",
      "Votre espace client est de nouveau accessible. Si vous n'êtes pas à l'origine de cette " +
        "demande, contactez votre conseiller sans tarder.",
      "/app/dashboard.html"
    );

    notifierTelegram("securite", "Client RÉACTIVÉ", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: `${user.firstName} ${user.lastName}` },
      { label: "Motif", valeur: motif },
      "Il peut de nouveau se connecter à son espace.",
    ]);

    return reply.send({ message: "Client réactivé. Il peut de nouveau se connecter." });
  });

  // ── Comptes ────────────────────────────────────────────
  app.get("/api/admin/accounts/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await prisma.account.findUnique({
      where: { id },
      include: {
        user: { omit: SECRETS_CLIENT },
        ledgerEntries: { orderBy: { createdAt: "desc" }, take: 100 },
      },
    });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });
    return account;
  });

  app.post("/api/admin/accounts/:id/toggle-block", async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    /* UN COMPTE CLÔTURÉ NE SE ROUVRE PAS PAR CE BOUTON.
       `nextStatus` ci-dessous est un BASCULEMENT : « tout ce qui n'est pas
       ACTIVE redevient ACTIVE ». Sur un compte CLOSED, un simple clic sur
       « Débloquer » l'aurait donc rouvert — en contournant le motif écrit, le
       contrôle du solde, celui des virements en cours et toute la journalisation
       de la clôture. Le refus est ici, dans la route, et pas seulement dans
       l'écran : un bouton caché n'est pas un contrôle d'accès.
       Voir routes/closure.ts pour la clôture et l'absence assumée de réouverture. */
    if (account.status === "CLOSED") {
      return reply.code(409).send({
        error:
          "Ce compte est clôturé : son état ne se bascule plus. La clôture est définitive — " +
          "aucune route ne la défait.",
      });
    }

    const nextStatus = account.status === "ACTIVE" ? "BLOCKED" : "ACTIVE";
    await prisma.account.update({ where: { id }, data: { status: nextStatus } });
    await logAdminAction(request.auth!.sub, "TOGGLE_ACCOUNT_BLOCK", "Account", id, { nextStatus });
    notifierTelegram(
      "securite",
      nextStatus === "BLOCKED" ? "Compte BLOQUÉ" : "Compte débloqué",
      async () => [
        { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
        { label: "Client", valeur: (await titulaireDuCompte(id)).nom },
        { label: "Numéro de compte", valeur: compteMasque(account.accountNumber) },
        {
          label: "Conséquence",
          valeur:
            nextStatus === "BLOCKED"
              ? "plus aucun virement ne peut partir de ce compte"
              : "le compte redevient utilisable",
        },
      ]
    );
    return reply.send({ status: nextStatus });
  });

  /* Pack 5 — Livret rémunéré : règle le taux d'intérêt annuel d'un compte.
     Ne fait rien côté grand livre : le crédit mensuel est posé par
     schedulerInteret.ts. Admin seulement — un titulaire ne fixe pas son
     propre taux. Un taux posé sur un compte CHECKING est accepté mais le
     ticker ne le traitera pas (filtre type=SAVINGS), on ne refuse donc
     pas pour ne pas forcer l'admin à convertir le type avant. */
  const interetSchema = z.object({
    rateAnnualBps: z.number().int().min(0).max(2000, "Taux limité à 20 %."),
  });
  app.patch("/api/admin/accounts/:id/interest-rate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = interetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable." });
    const updated = await prisma.account.update({
      where: { id },
      data: { interestRateAnnualBps: parsed.data.rateAnnualBps },
      select: { id: true, interestRateAnnualBps: true, type: true },
    });
    await logAdminAction(request.auth!.sub, "SET_INTEREST_RATE", "Account", id, {
      ancien: account.interestRateAnnualBps,
      nouveau: updated.interestRateAnnualBps,
    });
    return reply.send(updated);
  });

  app.post("/api/admin/accounts/:id/adjustment", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = adjustmentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    /* PAS D'ÉCRITURE SUR UN COMPTE CLÔTURÉ.
       La clôture exige un solde à zéro ; un ajustement manuel remettrait de
       l'argent — ou une dette — sur un compte que la banque a déclaré clos, et
       le titulaire ne peut plus ni le voir ni le vider. C'est le pendant, côté
       banque, du refus de créditer un compte clos par virement interne
       (routes/transfers.ts). Voir routes/closure.ts. */
    if (account.status === "CLOSED") {
      return reply.code(409).send({ error: REFUS_COMPTE_CLOTURE });
    }

    try {
      await applyManualAdjustment(id, parsed.data.amount, parsed.data.reason);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }

    await logAdminAction(request.auth!.sub, "MANUAL_ADJUSTMENT", "Account", id, parsed.data);
    const updated = await prisma.account.findUnique({ where: { id } });
    notifierTelegram("ajustement_solde", "Ajustement manuel d'un solde", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(id)).nom },
      { label: "Numéro de compte", valeur: compteMasque(account.accountNumber) },
      {
        label: "Mouvement",
        valeur: `${parsed.data.amount > 0 ? "+" : ""}${montantLisible(parsed.data.amount, account.currency)}`,
      },
      { label: "Nouveau solde", valeur: montantLisible(updated?.balance ?? 0, account.currency) },
      { label: "Motif", valeur: parsed.data.reason },
    ]);
    return reply.send({ balance: updated!.balance });
  });

  // ── IBAN du compte ─────────────────────────────────────
  app.post("/api/admin/accounts/:id/iban", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ibanSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    if (account.status === "CLOSED") {
      return reply.code(409).send({ error: REFUS_COMPTE_CLOTURE_COORDONNEES });
    }

    // Lu pour les DEUX modes : c'est le pays d'émission de la banque, et il
    // gouverne autant la fabrication automatique que la saisie manuelle.
    const setting = await getSiteSetting();

    let iban: string;
    if (parsed.data.mode === "manual") {
      iban = normalizeIban(parsed.data.iban);

      /* ── L'IBAN D'UN COMPTE OpenBanking EST UN IBAN QUE LA BANQUE ÉMET ──────
         isValidIban s'appuie sur le REGISTRE (61 pays) : il sert à ACCEPTER
         l'IBAN d'un TIERS, jamais à choisir celui d'un compte de la maison.
         Sans le contrôle ci-dessous, un administrateur posait à la main
         « GB29NWBK60161331926819 » ou un IBAN maltais sur un compte d'une
         banque dont SiteSetting.ibanCountry vaut « FR » — deux pays que
         buildIban REFUSE de fabriquer (« Pays IBAN non pris en charge »). Cet
         IBAN-là s'imprime ensuite sur l'attestation que le titulaire remet à
         un tiers pour être payé : il ne désigne aucun compte joignable.
         Deux barrières, de la plus large à la plus étroite :
          1. le pays doit être un pays d'ÉMISSION (SUPPORTED_IBAN_COUNTRIES) ;
          2. il doit être CELUI DE LA BANQUE (setting.ibanCountry), le même que
             celui du mode automatique — un compte n'a pas à sortir du pays
             d'établissement de la banque qui le tient.
         Le motif exact vient de controlerIban, comme le fait déjà
         controlerIbanDuPays dans lib/coordonneesBancaires.ts : « il vous manque
         quatre caractères » et « ce pays n'est pas le nôtre » ne se corrigent
         pas de la même façon. */
      const verdict = controlerIban(iban);
      if (!verdict.ok) {
        const attendu = longueurIbanAttendue(verdict.pays);
        const message =
          verdict.motif === "LONGUEUR"
            ? `Un IBAN ${nomDuPays(verdict.pays) ?? verdict.pays} compte exactement ${attendu} ` +
              `caractères ; celui-ci en compte ${verdict.longueurSaisie}.`
            : verdict.motif === "PAYS_SANS_IBAN"
              ? `Le pays « ${verdict.pays} » ne figure pas au référentiel IBAN de la banque : ` +
                `cet IBAN ne peut pas être contrôlé, il est donc refusé.`
              : verdict.motif === "CLE"
                ? "IBAN invalide : la clé de contrôle mod-97 ne tombe pas juste. Recopiez-le caractère par caractère."
                : "Cette saisie n'a pas la forme d'un IBAN : deux lettres de pays, deux chiffres de clé, puis le numéro de compte.";
        return reply.code(400).send({ error: message });
      }

      const paysBanque = setting.ibanCountry.toUpperCase();
      if (!SUPPORTED_IBAN_COUNTRIES.includes(verdict.pays)) {
        return reply.code(400).send({
          error:
            `OpenBanking n'émet pas d'IBAN ${nomDuPays(verdict.pays) ?? verdict.pays} : cet IBAN ne ` +
            `désignerait aucun compte joignable, et il serait pourtant imprimé sur l'attestation ` +
            `que le titulaire remet à ses payeurs. Le pays attendu est ` +
            `${nomDuPays(paysBanque) ?? paysBanque} (${paysBanque}).`,
        });
      }
      if (verdict.pays !== paysBanque) {
        return reply.code(400).send({
          error:
            `Cet IBAN est un IBAN ${nomDuPays(verdict.pays) ?? verdict.pays}, alors que la banque ` +
            `émet ses IBAN en ${nomDuPays(paysBanque) ?? paysBanque} (${paysBanque}, réglage ` +
            `« Pays de l'IBAN » du site). Corrigez l'IBAN, ou changez ce réglage si la banque a ` +
            `réellement changé de pays d'établissement.`,
        });
      }

      const taken = await prisma.account.findUnique({ where: { iban } });
      if (taken && taken.id !== id) {
        return reply.code(409).send({ error: "Cet IBAN est déjà attribué à un autre compte" });
      }
    } else {
      try {
        iban = await generateUniqueIban(setting.ibanCountry);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }

    const updated = await prisma.account.update({ where: { id }, data: { iban } });
    await logAdminAction(request.auth!.sub, "SET_ACCOUNT_IBAN", "Account", id, {
      mode: parsed.data.mode,
      ancienIban: account.iban,
      nouvelIban: iban,
    });

    // Un compte ouvert sans IBAN n'est réellement utilisable qu'une fois l'IBAN
    // attribué : le client doit l'apprendre, comme pour une ouverture de compte.
    if (!account.iban) {
      await notifyAccountCreated(account.userId, account.accountNumber, iban, account.currency);
    }

    return reply.send({
      message: "IBAN attribué",
      iban: updated.iban,
      ibanFormate: formatIban(iban),
    });
  });

  app.delete("/api/admin/accounts/:id/iban", async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });
    if (account.status === "CLOSED") {
      return reply.code(409).send({ error: REFUS_COMPTE_CLOTURE_COORDONNEES });
    }
    if (!account.iban) return reply.code(409).send({ error: "Ce compte n'a pas d'IBAN" });

    await prisma.account.update({ where: { id }, data: { iban: null } });
    await logAdminAction(request.auth!.sub, "REMOVE_ACCOUNT_IBAN", "Account", id, {
      ancienIban: account.iban,
    });
    return reply.send({ message: "IBAN retiré", iban: null });
  });

  // ── Devise du compte ───────────────────────────────────
  app.put("/api/admin/accounts/:id/currency", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = currencySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Compte introuvable" });

    if (account.status === "CLOSED") {
      return reply.code(409).send({
        error:
          "Ce compte est clôturé : sa devise ne se change plus. L'étiquette de devise figure sur " +
          "son relevé et sur son historique, tous deux définitivement arrêtés à la clôture.",
      });
    }

    const nouvelleDevise = parsed.data.currency;
    const ancienneDevise = account.currency;
    if (nouvelleDevise === ancienneDevise) {
      return reply.send({
        message: "Ce compte est déjà libellé dans cette devise. Aucun montant n'a été converti.",
        ancienneDevise,
        currency: ancienneDevise,
        balance: account.balance,
        conversionAppliquee: false,
      });
    }

    // CONVERSION DES MONTANTS. Le solde ET chaque écriture du grand livre sont
    // recalculés au taux de change saisi par l'administration (SiteSetting.fxRates),
    // via la devise de référence de la banque (defaultCurrency).
    //
    // Convention de la table : { "XOF": "650" } se lit « 1 defaultCurrency = 650 XOF ».
    // Pour passer d'une devise A à une devise B, on repasse par la référence R :
    //   montant_R = montant_A / taux[A]   (taux[R] = 1 par construction)
    //   montant_B = montant_R * taux[B]
    // soit un seul facteur multiplicatif :
    //   facteur = taux[B] / taux[A]
    const reglages = await getSiteSetting();
    const reference = reglages.defaultCurrency.toUpperCase();
    const taux = lireTaux(reglages.fxRates);
    const tauxA =
      ancienneDevise.toUpperCase() === reference ? 1 : taux[ancienneDevise.toUpperCase()];
    const tauxB =
      nouvelleDevise.toUpperCase() === reference ? 1 : taux[nouvelleDevise.toUpperCase()];

    // Sans taux pour l'une des deux devises, la conversion serait arbitraire :
    // on refuse plutôt que d'inventer un chiffre. L'admin doit d'abord renseigner
    // le taux dans les Réglages du site.
    if (!tauxA || !tauxB) {
      const manquantes = [
        !tauxA ? ancienneDevise.toUpperCase() : null,
        !tauxB ? nouvelleDevise.toUpperCase() : null,
      ].filter(Boolean);
      return reply.code(409).send({
        error:
          `Conversion impossible : aucun taux de change enregistré pour ${manquantes.join(" et ")}. ` +
          `Renseignez le taux dans « Réglages du site » (devise de référence : ${reference}) avant de changer la devise de ce compte.`,
      });
    }

    const facteur = new Prisma.Decimal(tauxB).div(tauxA);

    // Transaction : convertir chaque écriture au facteur, puis rejouer la chaîne
    // pour que les soldes successifs (balanceAfter) et le solde du compte restent
    // cohérents au centime près avec les montants convertis.
    const { balance, nbEcritures } = await prisma.$transaction(async (tx) => {
      const entries = await tx.ledgerEntry.findMany({
        where: { accountId: id },
        select: { id: true, amount: true },
      });
      for (const e of entries) {
        const converti = e.amount.mul(facteur).toDecimalPlaces(2);
        if (!converti.equals(e.amount)) {
          await tx.ledgerEntry.update({ where: { id: e.id }, data: { amount: converti } });
        }
      }
      // allowNegative : une simple mise à l'échelle préserve le signe du solde ;
      // on n'introduit aucun découvert, donc on ne bloque pas un compte déjà négatif.
      const nouveauSolde = await recomputeAccountChain(tx, id, { allowNegative: true });
      await tx.account.update({ where: { id }, data: { currency: nouvelleDevise } });
      return { balance: nouveauSolde, nbEcritures: entries.length };
    });

    await logAdminAction(request.auth!.sub, "SET_ACCOUNT_CURRENCY", "Account", id, {
      ancienneDevise,
      nouvelleDevise,
      ancienSolde: account.balance.toString(),
      nouveauSolde: balance.toString(),
      taux: facteur.toString(),
      ecrituresConverties: nbEcritures,
    });
    return reply.send({
      message:
        `Devise du compte changée de ${ancienneDevise} en ${nouvelleDevise}. ` +
        `Le solde et l'historique (${nbEcritures} écriture${nbEcritures > 1 ? "s" : ""}) ont été convertis ` +
        `au taux 1 ${ancienneDevise} = ${facteur.toFixed(6)} ${nouvelleDevise}.`,
      ancienneDevise,
      currency: nouvelleDevise,
      balance,
      taux: facteur.toString(),
      conversionAppliquee: true,
    });
  });

  // ── Écritures du registre (modification / suppression directe) ──
  // Le client a choisi la correction directe plutôt que la contre-passation :
  // la ligne d'origine disparaît vraiment, le journal d'audit est donc la SEULE
  // trace de ce qu'elle contenait. On y consigne l'état complet avant/après.
  app.put("/api/admin/ledger/:entryId", async (request, reply) => {
    const { entryId } = request.params as { entryId: string };
    const parsed = ledgerEditSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const before = await prisma.ledgerEntry.findUnique({ where: { id: entryId } });
    if (!before) return reply.code(404).send({ error: "Écriture introuvable" });

    /* On remonte de l'ÉCRITURE au COMPTE : le garde ne peut pas se poser sur
       l'écriture seule, elle ne porte aucun statut. updateLedgerEntry recalcule
       et RÉÉCRIT Account.balance — sur un compte clos, cela y remettrait un
       solde sans issue. Voir REFUS_COMPTE_CLOTURE. */
    const compteDeLEcriture = await prisma.account.findUnique({
      where: { id: before.accountId },
      select: { status: true },
    });
    if (compteDeLEcriture?.status === "CLOSED") {
      return reply.code(409).send({ error: REFUS_COMPTE_CLOTURE });
    }

    let result: { accountId: string; balance: Prisma.Decimal };
    try {
      result = await updateLedgerEntry(entryId, parsed.data);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }

    const after = await prisma.ledgerEntry.findUnique({ where: { id: entryId } });
    await logAdminAction(request.auth!.sub, "UPDATE_LEDGER_ENTRY", "LedgerEntry", entryId, {
      avant: ledgerSnapshot(before),
      apres: after ? ledgerSnapshot(after) : null,
      champsModifies: Object.keys(parsed.data),
      soldeRecalcule: result.balance.toString(),
    });

    return reply.send({
      message: "Écriture modifiée. Les soldes suivants et le solde du compte ont été recalculés.",
      entry: after,
      accountId: result.accountId,
      balance: result.balance,
    });
  });

  app.delete("/api/admin/ledger/:entryId", async (request, reply) => {
    const { entryId } = request.params as { entryId: string };
    const before = await prisma.ledgerEntry.findUnique({ where: { id: entryId } });
    if (!before) return reply.code(404).send({ error: "Écriture introuvable" });

    /* Même garde que la modification : deleteLedgerEntry recalcule et RÉÉCRIT
       Account.balance. Supprimer une écriture d'un compte clos y rend un solde
       non nul, que plus personne ne peut faire sortir. */
    const compteDeLEcriture = await prisma.account.findUnique({
      where: { id: before.accountId },
      select: { status: true },
    });
    if (compteDeLEcriture?.status === "CLOSED") {
      return reply.code(409).send({ error: REFUS_COMPTE_CLOTURE });
    }

    let result: { accountId: string; balance: Prisma.Decimal };
    try {
      result = await deleteLedgerEntry(entryId);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }

    await logAdminAction(request.auth!.sub, "DELETE_LEDGER_ENTRY", "LedgerEntry", entryId, {
      ecritureSupprimee: ledgerSnapshot(before),
      soldeRecalcule: result.balance.toString(),
    });

    return reply.send({
      message: "Écriture supprimée. Les soldes suivants et le solde du compte ont été recalculés.",
      accountId: result.accountId,
      balance: result.balance,
    });
  });

  // ── Virements ──────────────────────────────────────────
  app.get("/api/admin/transfers", async (request) => {
    const { status } = request.query as { status?: string };
    const banque = await bankIdPourFiltrage(request);
    return prisma.transfer.findMany({
      where: {
        ...(status ? { status: status as never } : {}),
        ...(banque ? transfertsDeLaBanque(banque) : {}),
      },
      include: {
        fromAccount: { include: { user: { omit: SECRETS_CLIENT } } },
        toAccount: { include: { user: { omit: SECRETS_CLIENT } } },
      },
      orderBy: { requestedAt: "desc" },
      take: 200,
    });
  });

  /*
   * POST /api/admin/transfers/:id/approve A ÉTÉ SUPPRIMÉE.
   *
   * Cette route héritée exécutait le virement sur-le-champ sans regarder ni progress
   * ni requirement, et acceptait même un virement mis en attente : elle contournait
   * entièrement le parcours en 4 étapes et déplaçait l'argent alors que le client
   * voyait encore une barre à 10 %. Le rejet vit désormais dans routes/transfers.ts
   * avec les autres décisions, derrière la garde `loadActionable`.
   *
   * Le SEUL chemin d'exécution est POST /api/admin/transfers/:id/advance : l'argent
   * ne bouge qu'au palier 100 %, dans une transaction gardée.
   */

  app.post("/api/admin/transfers/:id/block", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    // Garde et écriture en un seul ordre SQL : pas de fenêtre entre la lecture du
    // statut et sa modification.
    const claim = await prisma.transfer.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "BLOCKED", decisionNote: parsed.data.reason },
    });
    if (claim.count === 0) {
      const exists = await prisma.transfer.findUnique({ where: { id }, select: { id: true } });
      if (!exists) return reply.code(404).send({ error: "Virement introuvable" });
      return reply.code(409).send({ error: "Seul un virement en attente peut être bloqué" });
    }

    await logAdminAction(request.auth!.sub, "BLOCK_TRANSFER", "Transfer", id, {
      reason: parsed.data.reason,
    });
    return reply.send({ message: "Virement bloqué" });
  });

  app.post("/api/admin/transfers/:id/unblock", async (request, reply) => {
    const { id } = request.params as { id: string };
    const claim = await prisma.transfer.updateMany({
      where: { id, status: "BLOCKED" },
      data: { status: "PENDING", decisionNote: null },
    });
    if (claim.count === 0) {
      const exists = await prisma.transfer.findUnique({ where: { id }, select: { id: true } });
      if (!exists) return reply.code(404).send({ error: "Virement introuvable" });
      return reply.code(409).send({ error: "Ce virement n'est pas bloqué" });
    }

    await logAdminAction(request.auth!.sub, "UNBLOCK_TRANSFER", "Transfer", id);
    return reply.send({ message: "Virement débloqué, remis en attente" });
  });

  // ── Cartes ─────────────────────────────────────────────

  /**
   * LES SEULS FILTRES DE STATUT ACCEPTÉS PAR GET /api/admin/cards.
   *
   * Le filtre partait auparavant en base tel quel (`status as never`). Une
   * valeur qui n'appartient pas à l'énumération faisait remonter l'exception
   * Prisma jusqu'au gestionnaire d'erreurs par défaut, et le corps du 500
   * rendu au navigateur contenait le CHEMIN ABSOLU du fichier source sur le
   * serveur ainsi qu'un extrait du code. Mesuré : `?status=PAS_UN_STATUT`
   * → 500 dont le message citait le chemin absolu du fichier et les lignes
   * de cette route. Une simple casse différente suffisait (`?status=active`).
   *
   * Ce tableau est désormais l'UNIQUE endroit à compléter quand une valeur
   * s'ajoute à CardStatus — c'est le rôle qu'occupait le cast `as never`, qui
   * n'alertait sur rien. Et il ne se contente pas de le dire : le contrôle
   * d'exhaustivité juste en dessous fait ÉCHOUER `tsc` tant qu'une valeur de
   * l'énumération manque à l'appel.
   */
  const STATUTS_CARTE = ["PENDING", "ACTIVE", "BLOCKED", "REJECTED", "NOT_ACTIVATED"] as const;

  /** CardStatus, sans dépendre de la forme sous laquelle Prisma exporte ses enums. */
  type StatutCarte = NonNullable<Prisma.CardCreateInput["status"]>;
  /** Vide tant que le tableau couvre l'énumération ; sinon la ligne suivante ne compile plus. */
  type StatutCarteOublie = Exclude<StatutCarte, (typeof STATUTS_CARTE)[number]>;
  const _STATUTS_CARTE_EXHAUSTIFS: [StatutCarteOublie] extends [never]
    ? true
    : "Complétez STATUTS_CARTE : une valeur de CardStatus n'y figure pas." = true;
  void _STATUTS_CARTE_EXHAUSTIFS;

  app.get("/api/admin/cards", async (request, reply) => {
    const { status } = request.query as { status?: string };
    /* Une valeur inconnue est REFUSÉE (400), pas silencieusement ignorée :
       rendre la liste complète sous un filtre que l'écran croit appliqué
       ferait lire « Non activées » au-dessus de cartes actives. Le paramètre
       absent ou vide reste, lui, la demande légitime de « toutes les cartes ». */
    if (status && !(STATUTS_CARTE as readonly string[]).includes(status)) {
      return reply.code(400).send({
        error: `Filtre de statut inconnu : « ${status} ». Valeurs acceptées : ${STATUTS_CARTE.join(", ")}.`,
      });
    }
    const banque = await bankIdPourFiltrage(request);
    return prisma.card.findMany({
      where: {
        ...(status ? { status: status as StatutCarte } : {}),
        ...(banque ? { account: { user: { bankId: banque } } } : {}),
      },
      omit: { panEncrypted: true, cvvEncrypted: true },
      include: { account: { include: { user: { omit: SECRETS_CLIENT } } } },
      orderBy: { requestedAt: "desc" },
    });
  });

  app.post("/api/admin/cards/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const card = await prisma.card.findUnique({
      where: { id },
      include: { account: { include: { user: true } } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    if (card.status !== "PENDING") {
      /* NOT_ACTIVATED N'EST PAS UNE DEMANDE : la carte est déjà émise, elle
         porte déjà un numéro et un CVV. La réapprouver en générerait de
         nouveaux et invaliderait ceux que le titulaire a peut-être déjà en
         main. On l'oriente vers la remise en service, qui ne touche que le
         statut : POST /api/admin/cards/:id/activate. */
      return reply.code(409).send({
        error:
          card.status === "NOT_ACTIVATED"
            ? "Cette carte est déjà émise et marquée « non activée ». Utilisez « Activer » pour la mettre en service : approuver de nouveau lui donnerait un numéro tout neuf."
            : "Cette carte n'est pas en attente de validation",
      });
    }

    /* AUCUNE CARTE N'EST ÉMISE SUR UN DOSSIER CLÔTURÉ.
       La file des cartes est à validation manuelle : une demande déposée avant
       la clôture peut y dormir et être approuvée APRÈS, par un conseiller qui
       vide sa file. Sans ce refus, l'approbation faisait naître un PAN complet,
       un CVV et un courriel « carte activée » sur un compte que la banque a
       déclaré clos — et le titulaire pouvait ensuite les lire par POST
       /api/client/cards/:id/reveal. C'est le même garde que POST
       /api/admin/cards/:id/toggle-block quelques lignes plus bas, et que POST
       /api/client/cards (routes/client.ts). La clôture, elle, ferme désormais
       ces demandes dormantes en les passant à REJECTED (routes/closure.ts) :
       ce contrôle-ci reste le filet pour toute demande créée entre-temps. */
    if (card.account.status === "CLOSED" || card.account.user.status === "CLOSED") {
      return reply.code(409).send({
        error:
          card.account.status === "CLOSED"
            ? "Le compte de cette carte est clôturé : aucune carte ne peut plus y être émise."
            : "La relation de ce titulaire est clôturée : aucune carte ne peut plus être émise.",
      });
    }

    const cardNumber = generateCardNumber();
    const cvv = generateCvv();
    const now = new Date();
    const expiry = new Date(now.getFullYear() + 3, now.getMonth());
    const holder = `${card.account.user.firstName} ${card.account.user.lastName}`.toUpperCase();

    await prisma.card.update({
      where: { id },
      data: {
        status: "ACTIVE",
        last4: cardNumber.slice(-4),
        // Chiffré et non haché : le titulaire doit pouvoir consulter sa carte.
        panEncrypted: encryptSecret(cardNumber),
        cvvEncrypted: encryptSecret(cvv),
        holderName: holder,
        expiryMonth: expiry.getMonth() + 1,
        expiryYear: expiry.getFullYear(),
        decidedAt: now,
        decidedById: request.auth!.sub,
      },
    });
    await logAdminAction(request.auth!.sub, "APPROVE_CARD", "Card", id);

    // ⚠️ Courrier au titulaire : ni le numéro complet ni le CVV n'y figurent —
    // le modèle renvoie vers l'espace client pour les consulter. Non attendu.
    notifierParEmail("carte_activee", card.account.user.email, {
      prenom: card.account.user.firstName,
      // Lu sur la carte, JAMAIS écrit en dur : ce texte disait « virtuelle » à
      // tout le monde, y compris au titulaire d'une carte physique.
      typeCarte: libelleFormatCarte(card.format),
      derniersChiffres: cardNumber.slice(-4),
      lienEspace: lienEspaceClient(),
    });

    // ⚠️ Ni le numéro complet ni le CVV ne partent sur Telegram : la carte n'est
    // identifiée que par ses quatre derniers chiffres.
    notifierTelegram("carte_decision", "Carte ACTIVÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Titulaire", valeur: holder },
      { label: "Compte", valeur: compteMasque(card.account.accountNumber) },
      { label: "Carte", valeur: `•••• ${cardNumber.slice(-4)}` },
      { label: "Expiration", valeur: `${expiry.getMonth() + 1}/${expiry.getFullYear()}` },
    ]);

    return reply.send({
      message:
        "Carte activée. Le titulaire peut désormais consulter son numéro et son CVV depuis son espace client.",
      cardNumber: groupPan(cardNumber),
      cvv,
      holderName: holder,
      expiryMonth: expiry.getMonth() + 1,
      expiryYear: expiry.getFullYear(),
    });
  });

  app.post("/api/admin/cards/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const card = await prisma.card.findUnique({ where: { id } });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    if (card.status !== "PENDING") {
      /* Même raison qu'à l'approbation : REJECTED clôt une DEMANDE. Une carte
         déjà émise — active, bloquée ou non activée — ne se « rejette » pas ;
         elle se bloque, ou se supprime si elle a été attribuée par erreur. */
      return reply.code(409).send({
        error:
          card.status === "NOT_ACTIVATED"
            ? "Cette carte est déjà émise et marquée « non activée » : une demande n'est plus en jeu. Supprimez-la si elle a été attribuée par erreur."
            : "Cette carte n'est pas en attente de validation",
      });
    }

    await prisma.card.update({
      where: { id },
      data: {
        status: "REJECTED",
        decidedAt: new Date(),
        decidedById: request.auth!.sub,
        decisionNote: parsed.data.reason,
      },
    });
    await logAdminAction(request.auth!.sub, "REJECT_CARD", "Card", id, {
      reason: parsed.data.reason,
    });
    notifierTelegram("carte_decision", "Demande de carte REJETÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
      { label: "Motif", valeur: parsed.data.reason },
    ]);
    return reply.send({ message: "Demande de carte rejetée" });
  });

  /* ═══════════════════════════════════════════════════════════════════════
     LES TROIS ROUTES QUI CHANGENT LE STATUT D'UNE CARTE PRENNENT LA CARTE
     EN UN SEUL ORDRE SQL

     LE DÉFAUT QUE CE BLOC FERME. /toggle-block, /deactivate et /activate
     LISAIENT le statut (findUnique), décidaient, puis ÉCRIVAIENT dans un
     SECOND ordre (update) qui ne redisait pas la condition. Entre les deux, un
     autre conseiller pouvait écrire à son tour — et les mêmes boutons vivent
     sur DEUX écrans, la liste des cartes et la fiche client. Les deux appels
     répondaient alors 200, et le dernier à écrire gagnait. Mesuré : 25 tours,
     /toggle-block et /deactivate lancés ensemble sur la même carte active,
     24 tours où le blocage est confirmé à l'écran mais où la carte relue est
     « non activée ». Un blocage disparaissait donc de l'écran du conseiller
     ET de celui du titulaire, remplacé par un état qui dit « pas encore mise
     en service » — exactement ce que le graphe des transitions ci-dessous dit
     vouloir empêcher (« relabelliser une carte SANCTIONNÉE en non activée
     effacerait la sanction »).

     LE REMÈDE, DÉJÀ ÉCRIT PLUS HAUT POUR LES VIREMENTS (POST
     /api/admin/transfers/:id/block) : condition et écriture dans le MÊME ordre,
     par `updateMany`. Prisma le traduit en un `UPDATE "Card" … WHERE id = $1
     AND status = $2 AND EXISTS(… dossier ouvert …)` — le statut reste un
     prédicat de colonne, pas une sous-requête d'identifiants. Postgres
     verrouille la ligne puis RÉÉVALUE ce prédicat sur la version validée : des
     deux appels concurrents, un seul peut compter 1. L'autre compte 0, relit
     la carte et rend le refus qui correspond à l'état RÉEL.

     La lecture d'entrée demeure : elle sert à choisir le message et, pour la
     bascule, à calculer l'état d'après. Elle ne garde plus rien à elle seule.
     Audit, notification au titulaire et Telegram ne partent qu'après une prise
     réussie : une action qui n'a rien écrit ne doit rien annoncer.
     ═══════════════════════════════════════════════════════════════════════ */

  /** Ce qu'il faut lire d'une carte pour décider, refuser, tracer et notifier. */
  const CARTE_POUR_STATUT = {
    accountId: true,
    status: true,
    last4: true,
    format: true,
    account: { select: { status: true, user: { select: { status: true } } } },
  } as const;
  type CartePourStatut = Prisma.CardGetPayload<{ select: typeof CARTE_POUR_STATUT }>;

  const lireCartePourStatut = (id: string) =>
    prisma.card.findUnique({ where: { id }, select: CARTE_POUR_STATUT });

  /**
   * Compte ou titulaire clos : on ne retouche plus l'état des cartes. La
   * clôture les a POSÉES à BLOCKED (routes/closure.ts) ; les rouvrir depuis
   * ces routes contredirait la fermeture du dossier.
   */
  function motifDossierClos(carte: CartePourStatut): string | null {
    if (carte.account.status === "CLOSED") {
      return "Le compte de cette carte est clôturé : son état n'est plus modifiable.";
    }
    if (carte.account.user.status === "CLOSED") {
      return "La relation de ce titulaire est clôturée : l'état de ses cartes n'est plus modifiable.";
    }
    return null;
  }

  /** La même condition, écrite pour le `where` d'un updateMany. */
  const DOSSIER_OUVERT: Prisma.CardWhereInput = {
    account: { status: { not: "CLOSED" }, user: { status: { not: "CLOSED" } } },
  };

  /**
   * Refus quand la carte existe, qu'aucun motif connu ne s'applique, et que la
   * prise a pourtant échoué : quelqu'un d'autre a écrit entre-temps. On ne
   * rejoue RIEN — rejouer une bascule, c'est écrire l'inverse de ce que le
   * conseiller a vu à l'écran.
   */
  const ETAT_CARTE_CHANGE =
    "L'état de cette carte vient de changer (autre écran, ou clôture en cours). " +
    "Rien n'a été modifié par cette demande : rechargez la page pour voir l'état réel.";

  app.post("/api/admin/cards/:id/toggle-block", async (request, reply) => {
    const { id } = request.params as { id: string };

    /* CE GARDE N'EST PAS ÉLARGI À NOT_ACTIVATED, ET C'EST UNE DÉCISION.
       1) Bloquer n'aurait aucun objet : une carte non activée n'ouvre déjà
          rien — POST /api/client/cards/:id/reveal exige ACTIVE, et une carte
          ne porte aucune écriture du grand livre. Il n'y a rien à fermer.
       2) L'état d'après est calculé par BASCULE binaire. Si on laissait entrer
          NOT_ACTIVATED sans la réécrire, « Débloquer » la ferait passer à
          ACTIVE — c'est-à-dire mettre une carte en service par le bouton de
          déblocage, hors de POST .../activate et de sa trace.
       Une carte non activée perdue ou compromise se SUPPRIME (DELETE
       /api/admin/cards/:id) : cela efface aussi son numéro chiffré, ce qu'un
       blocage ne ferait pas.
       Écrit UNE fois et appelé DEUX fois : à la lecture d'entrée, puis sur
       l'état relu si la prise a échoué. Les deux refus disent donc la même
       chose, ce qui est le point — le second n'est pas un refus au rabais. */
    const motifRefus = (c: CartePourStatut): string | null => {
      if (c.status !== "ACTIVE" && c.status !== "BLOCKED") {
        return c.status === "NOT_ACTIVATED"
          ? "Cette carte n'est pas activée : elle n'ouvre rien, il n'y a donc rien à bloquer. Activez-la d'abord, ou supprimez-la si elle a été attribuée par erreur."
          : "Seule une carte active ou bloquée peut changer d'état";
      }
      /* La clôture DÉSACTIVE les cartes en POSANT l'état BLOCKED. Ce bouton,
         lui, BASCULE : un second clic les aurait toutes réactivées sur un
         compte — ou un titulaire — clos. */
      return motifDossierClos(c);
    };

    const card = await lireCartePourStatut(id);
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    const refus = motifRefus(card);
    if (refus) return reply.code(409).send({ error: refus });

    const nextStatus = card.status === "ACTIVE" ? "BLOCKED" : "ACTIVE";
    /* `status: card.status` : la bascule ne s'applique qu'à l'état EXACT qui a
       été lu et affiché. Si la carte a changé entre-temps, la prise compte 0
       plutôt que d'écrire l'inverse de ce que le conseiller croyait faire. */
    const prise = await prisma.card.updateMany({
      where: { id, status: card.status, ...DOSSIER_OUVERT },
      data: { status: nextStatus },
    });
    if (prise.count === 0) {
      const relue = await lireCartePourStatut(id);
      if (!relue) return reply.code(404).send({ error: "Carte introuvable" });
      return reply.code(409).send({ error: motifRefus(relue) ?? ETAT_CARTE_CHANGE });
    }

    await logAdminAction(request.auth!.sub, "TOGGLE_CARD_BLOCK", "Card", id, { nextStatus });
    notifierTelegram(
      "carte_decision",
      nextStatus === "BLOCKED" ? "Carte BLOQUÉE" : "Carte débloquée",
      async () => [
        { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
        { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
        { label: "Carte", valeur: card.last4 ? `•••• ${card.last4}` : "sans numéro enregistré" },
      ]
    );
    return reply.send({ status: nextStatus });
  });

  /* ====================================================================
     MISE EN SERVICE D'UNE CARTE ÉMISE — les deux sens
     ====================================================================
     DEUX ROUTES EXPLICITES, PAS UNE BASCULE. La bascule de blocage juste
     au-dessus porte déjà son propre avertissement : un second clic rejoue
     l'état inverse, ce qui est précisément le piège quand deux écrans (la
     liste des cartes et la fiche client) proposent le même bouton. Ici,
     « /deactivate » POSE NOT_ACTIVATED et « /activate » POSE ACTIVE : deux
     clics de suite sur le même bouton ne font rien de plus qu'un seul.

     LE GRAPHE COMPLET DES TRANSITIONS DE CardStatus, après ces deux routes :
       PENDING       → ACTIVE | REJECTED      (approve / reject)
       ACTIVE        ⇄ BLOCKED                (toggle-block)
       ACTIVE        ⇄ NOT_ACTIVATED          (deactivate / activate)
     NOT_ACTIVATED n'a donc d'arête qu'avec ACTIVE. Depuis BLOCKED, il faut
     d'abord débloquer : relabelliser une carte SANCTIONNÉE en « non activée »
     effacerait la sanction de l'écran, alors que les deux états n'ouvrent
     rien de la même manière.

     AUCUN MONTANT, AUCUNE ÉCRITURE : une carte ne porte aucune relation vers
     LedgerEntry ni vers Transfer. Ces deux routes ne touchent qu'une colonne
     de statut. Ni le numéro chiffré ni le CVV ne sont lus, écrits ni
     régénérés — c'est toute la différence avec « Approuver ».
  */

  /**
   * Pack 2 — RÉÉMETTRE une carte opposée.
   * Crée une NOUVELLE carte ACTIVE pour le même compte, recopiant holderName /
   * tier / format de l'ancienne ; régénère un nouveau PAN + CVV ; marque
   * l'ancienne comme remplacée (replacedById → nouvelle). L'ancienne reste
   * BLOCKED, son histoire est conservée, le client voit dans son espace
   * « Ancienne carte **** 1234 — remplacée par **** 5678 ».
   *
   * Exige que la carte soit BLOCKED : réémettre une carte active sans la
   * bloquer d'abord n'a pas de sens. L'ancienne carte perd aussi ses
   * panEncrypted / cvvEncrypted : un numéro opposé ne doit plus pouvoir
   * sortir, même par la révélation admin.
   */
  app.post("/api/admin/cards/:id/reissue", async (request, reply) => {
    const { id } = request.params as { id: string };
    const card = await prisma.card.findUnique({
      where: { id },
      include: {
        account: { include: { user: true } },
      },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    if (card.status !== "BLOCKED") {
      return reply.code(409).send({
        error: "Seule une carte BLOQUÉE peut être réémise. Bloquez-la d'abord.",
      });
    }
    if (card.replacedById) {
      return reply.code(409).send({
        error: "Cette carte a déjà été remplacée. Voir la carte remplaçante.",
      });
    }

    const cardNumber = generateCardNumber();
    const cvv = generateCvv();
    const now = new Date();
    const expiry = new Date(now.getFullYear() + 3, now.getMonth());
    const holder =
      card.holderName ||
      `${card.account.user.firstName} ${card.account.user.lastName}`.toUpperCase();

    /* Transaction : la création de la nouvelle carte, le lien replacedById et
       l'effacement du numéro chiffré de l'ancienne doivent être atomiques.
       Sinon on pourrait avoir une carte remplaçante sans lien, ou pire une
       vieille carte dont le numéro reste déchiffrable. */
    const nouvelle = await prisma.$transaction(async (tx) => {
      const neuve = await tx.card.create({
        data: {
          accountId: card.accountId,
          status: "ACTIVE",
          last4: cardNumber.slice(-4),
          panEncrypted: encryptSecret(cardNumber),
          cvvEncrypted: encryptSecret(cvv),
          holderName: holder,
          expiryMonth: expiry.getMonth() + 1,
          expiryYear: expiry.getFullYear(),
          tier: card.tier,
          format: card.format,
          decidedAt: now,
          decidedById: request.auth!.sub,
          /* Plafonds repris à l'identique : si le client avait réglé 500 € de
             paiement/jour sur la carte perdue, sa nouvelle carte doit arriver
             avec la même configuration. */
          limitDailyPaymentCents: card.limitDailyPaymentCents,
          limitDailyWithdrawCents: card.limitDailyWithdrawCents,
          limitDailyOnlineCents: card.limitDailyOnlineCents,
          limitMonthlyPaymentCents: card.limitMonthlyPaymentCents,
        },
      });
      await tx.card.update({
        where: { id: card.id },
        data: {
          replacedById: neuve.id,
          /* Numéro et CVV effacés : une carte opposée ne doit plus pouvoir
             sortir par /api/admin/cards/:id/reveal ni par aucun autre canal. */
          panEncrypted: null,
          cvvEncrypted: null,
        },
      });
      return neuve;
    });

    await logAdminAction(request.auth!.sub, "REISSUE_CARD", "Card", nouvelle.id, {
      remplaceCarteId: card.id,
      derniers4Avant: card.last4 || null,
      derniers4Apres: cardNumber.slice(-4),
    });

    notifierTelegram("carte_reemise", "Carte réémise après opposition", async () => [
      { label: "Admin", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Titulaire", valeur: holder },
      { label: "Ancienne", valeur: `•••• ${card.last4 || "????"}` },
      { label: "Nouvelle", valeur: `•••• ${cardNumber.slice(-4)}` },
    ]);

    return reply.send({
      message:
        "Nouvelle carte émise. Le titulaire peut consulter son numéro et son CVV depuis son espace client.",
      newCardId: nouvelle.id,
      last4: cardNumber.slice(-4),
      cardNumber: groupPan(cardNumber),
      cvv,
      holderName: holder,
      expiryMonth: expiry.getMonth() + 1,
      expiryYear: expiry.getFullYear(),
    });
  });

  /** Marque une carte ACTIVE comme « non activée » : émise, pas encore en service. */
  app.post("/api/admin/cards/:id/deactivate", async (request, reply) => {
    const { id } = request.params as { id: string };

    const motifRefus = (c: CartePourStatut): string | null => {
      if (c.status === "NOT_ACTIVATED") return "Cette carte est déjà marquée « non activée »";
      if (c.status !== "ACTIVE") {
        return c.status === "BLOCKED"
          ? "Cette carte est bloquée. Débloquez-la d'abord si vous voulez la remettre à l'état « non activée » : les deux états ne disent pas la même chose au titulaire."
          : "Seule une carte active peut être marquée « non activée » : les autres ne sont pas encore émises.";
      }
      return motifDossierClos(c);
    };

    const card = await lireCartePourStatut(id);
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    const refus = motifRefus(card);
    if (refus) return reply.code(409).send({ error: refus });

    /* LA GARDE EST DANS L'ORDRE D'ÉCRITURE. Sans `status: "ACTIVE"` ici, un
       blocage confirmé à la même seconde depuis l'autre écran était écrasé et
       la carte s'affichait « non activée » : la sanction disparaissait. */
    const prise = await prisma.card.updateMany({
      where: { id, status: "ACTIVE", ...DOSSIER_OUVERT },
      data: { status: "NOT_ACTIVATED" },
    });
    if (prise.count === 0) {
      const relue = await lireCartePourStatut(id);
      if (!relue) return reply.code(404).send({ error: "Carte introuvable" });
      return reply.code(409).send({ error: motifRefus(relue) ?? ETAT_CARTE_CHANGE });
    }

    await logAdminAction(request.auth!.sub, "DEACTIVATE_CARD", "Card", id, {
      statutAvant: "ACTIVE",
      nouveauStatut: "NOT_ACTIVATED",
      last4: card.last4,
      format: card.format,
    });

    /* Le titulaire l'apprend dans son espace, il ne le découvre pas en
       ouvrant par hasard la page de ses cartes : la mention « non activée »
       lui retire l'accès au numéro complet. Jamais attendue (voir
       lib/notifications.ts) : une notification perdue n'annule pas l'acte. */
    void notifyAccountOwner(
      card.accountId,
      "CARD_STATUS",
      "Votre carte n'est pas encore activée",
      card.format === "PHYSICAL"
        ? `Votre carte ${card.last4 ? `se terminant par ${card.last4} ` : ""}est établie mais pas encore activée. Elle vous parvient par courrier ; son numéro complet sera consultable ici dès que votre conseiller aura confirmé l'activation.`
        : `Votre carte ${card.last4 ? `se terminant par ${card.last4} ` : ""}est établie mais pas encore activée. Son numéro complet sera consultable ici dès que votre conseiller aura confirmé l'activation.`,
      "/app/cards.html"
    );

    notifierTelegram("carte_decision", "Carte marquée NON ACTIVÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
      { label: "Carte", valeur: card.last4 ? `•••• ${card.last4}` : "sans numéro enregistré" },
      { label: "Format", valeur: libelleFormatCarte(card.format) },
    ]);

    return reply.send({
      status: "NOT_ACTIVATED",
      message:
        "Carte marquée « non activée ». Le titulaire la voit désormais ainsi et ne peut plus consulter son numéro complet ; son numéro chiffré, lui, est conservé.",
    });
  });

  /** Remet en service une carte « non activée ». C'est le chemin de retour. */
  app.post("/api/admin/cards/:id/activate", async (request, reply) => {
    const { id } = request.params as { id: string };

    /* GARDE ESSENTIELLE : cette route ne prend QUE des cartes non activées.
       Elle pose ACTIVE sans générer de numéro, sans CVV, sans courrier et
       sans la trace « APPROVE_CARD ». L'ouvrir à PENDING mettrait en service
       une carte qui n'a jamais été émise — une carte active sans numéro. */
    const motifRefus = (c: CartePourStatut): string | null => {
      if (c.status !== "NOT_ACTIVATED") {
        return c.status === "ACTIVE"
          ? "Cette carte est déjà active"
          : c.status === "PENDING"
            ? "Cette carte n'est pas encore émise : passez par « Approuver », qui lui attribue son numéro et son CVV."
            : "Seule une carte marquée « non activée » peut être remise en service ici.";
      }
      return motifDossierClos(c);
    };

    const card = await lireCartePourStatut(id);
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    const refus = motifRefus(card);
    if (refus) return reply.code(409).send({ error: refus });

    /* La même garde que ci-dessus, mais dans l'ordre qui écrit : une clôture
       qui bloque les cartes à la même seconde ne doit pas voir la sienne
       remise en service par cet appel. */
    const prise = await prisma.card.updateMany({
      where: { id, status: "NOT_ACTIVATED", ...DOSSIER_OUVERT },
      data: { status: "ACTIVE" },
    });
    if (prise.count === 0) {
      const relue = await lireCartePourStatut(id);
      if (!relue) return reply.code(404).send({ error: "Carte introuvable" });
      return reply.code(409).send({ error: motifRefus(relue) ?? ETAT_CARTE_CHANGE });
    }

    await logAdminAction(request.auth!.sub, "ACTIVATE_CARD", "Card", id, {
      statutAvant: "NOT_ACTIVATED",
      nouveauStatut: "ACTIVE",
      last4: card.last4,
      format: card.format,
    });

    void notifyAccountOwner(
      card.accountId,
      "CARD_STATUS",
      "Votre carte est activée",
      `Votre carte ${card.last4 ? `se terminant par ${card.last4} ` : ""}est désormais active. Vous pouvez consulter son numéro complet et son cryptogramme depuis votre espace, rubrique « Mes cartes ».`,
      "/app/cards.html"
    );

    notifierTelegram("carte_decision", "Carte remise en service", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
      { label: "Carte", valeur: card.last4 ? `•••• ${card.last4}` : "sans numéro enregistré" },
    ]);

    return reply.send({
      status: "ACTIVE",
      message:
        "Carte activée. Le titulaire peut de nouveau consulter son numéro et son CVV depuis son espace client.",
    });
  });

  /**
   * Révèle le numéro complet et le CVV d'une carte à l'admin.
   * Route DÉDIÉE, jamais dans une liste, et chaque appel est journalisé :
   * une consultation de données de carte doit laisser une trace nominative.
   */
  app.get("/api/admin/cards/:id/reveal", async (request, reply) => {
    const { id } = request.params as { id: string };
    const card = await prisma.card.findUnique({
      where: { id },
      include: { account: { include: { user: { omit: SECRETS_CLIENT } } } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    /* CE TEST PORTE SUR LE PAN, PAS SUR LE STATUT — et c'est volontaire.
       Une carte NOT_ACTIVATED garde le numéro chiffré qu'elle avait quand elle
       était active : l'administrateur peut donc encore le lire, chaque lecture
       étant nominative et journalisée juste en dessous. C'est ce qu'il faut
       pour établir une carte physique avant de la mettre en service. Le
       TITULAIRE, lui, ne l'obtient pas : POST /api/client/cards/:id/reveal
       exige ACTIVE (routes/client.ts).

       L'ÉCRAN SUIT DÉSORMAIS CE DROIT. Il ne proposait « Révéler » que sur une
       carte active : le seul moment où le conseiller a besoin de relire le
       numéro — la carte est émise, elle part à l'impression ou par la poste,
       elle n'est pas encore en service — était précisément celui où le bouton
       manquait. Le contournement mesuré était pire que le geste : activer puis
       désactiver pour lire, soit DEUX notifications contradictoires au
       titulaire et une fenêtre pendant laquelle il pouvait, lui, révéler son
       numéro. admin-panel/cards.html rend donc le bouton sur ACTIVE et sur
       NOT_ACTIVATED. Aucun droit nouveau n'est créé ici : la lecture reste
       nominative et journalisée (REVEAL_CARD, juste en dessous). */
    if (!card.panEncrypted) {
      return reply.code(409).send({
        error:
          "Cette carte n'a pas de numéro conservé (carte antérieure au chiffrement, ou non encore activée). Il faut la réémettre.",
      });
    }

    const pan = decryptSecret(card.panEncrypted);
    const cvv = decryptSecret(card.cvvEncrypted);
    if (!pan) {
      return reply.code(409).send({
        error:
          "Le numéro de carte est illisible (clé de chiffrement différente ou donnée altérée). Réémettez la carte.",
      });
    }

    await logAdminAction(request.auth!.sub, "REVEAL_CARD", "Card", id, {
      last4: card.last4,
      clientId: card.account.userId,
    });

    return reply.send({
      id: card.id,
      cardNumber: groupPan(pan),
      cvv,
      holderName: card.holderName,
      expiryMonth: card.expiryMonth,
      expiryYear: card.expiryYear,
      status: card.status,
      titulaire: `${card.account.user.firstName} ${card.account.user.lastName}`,
    });
  });

  /** Modifie une carte : identité gravée, expiration, et éventuellement numéro/CVV saisis à la main. */
  app.put("/api/admin/cards/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = cardEditSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const card = await prisma.card.findUnique({ where: { id } });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });

    const { holderName, expiryMonth, expiryYear, cardNumber, cvv, tier, format, requestedAt } =
      parsed.data;
    const data: Prisma.CardUpdateInput = {};
    if (holderName !== undefined) data.holderName = holderName.toUpperCase();
    if (expiryMonth !== undefined) data.expiryMonth = expiryMonth;
    if (expiryYear !== undefined) data.expiryYear = expiryYear;
    if (tier !== undefined) data.tier = tier;
    if (format !== undefined) data.format = format;
    if (requestedAt !== undefined) data.requestedAt = requestedAt;
    if (cardNumber !== undefined) {
      data.panEncrypted = encryptSecret(cardNumber);
      data.last4 = cardNumber.slice(-4);
    }
    if (cvv !== undefined) data.cvvEncrypted = encryptSecret(cvv);

    const updated = await prisma.card.update({
      where: { id },
      data,
      omit: { panEncrypted: true, cvvEncrypted: true },
    });

    // On journalise les CHAMPS touchés, jamais les valeurs secrètes elles-mêmes.
    // Exception assumée : la gamme et la DATE DE DEMANDE partent avec leur
    // ancienne ET leur nouvelle valeur. Réécrire une date de demande, c'est
    // retoucher un historique que le client voit sur son espace : l'acte doit
    // rester reconstituable. Ni l'une ni l'autre n'est un secret.
    await logAdminAction(request.auth!.sub, "UPDATE_CARD", "Card", id, {
      champsModifies: Object.keys(parsed.data),
      numeroRemplace: cardNumber !== undefined,
      cvvRemplace: cvv !== undefined,
      ancienLast4: card.last4,
      nouveauLast4: updated.last4,
      ...(tier !== undefined ? { ancienneGamme: card.tier, nouvelleGamme: updated.tier } : {}),
      // Le FORMAT part lui aussi avec son ancienne et sa nouvelle valeur : ce
      // n'est pas un secret, et c'est la seule trace qui dira, plus tard, quand
      // et par qui une carte a été déclarée physique.
      ...(format !== undefined ? { ancienFormat: card.format, nouveauFormat: updated.format } : {}),
      ...(requestedAt !== undefined
        ? {
            ancienneDateDemande: card.requestedAt.toISOString(),
            nouvelleDateDemande: updated.requestedAt.toISOString(),
          }
        : {}),
    });

    /* CHANGEMENT DE FORMAT : le titulaire est prévenu dans son espace.
       La gamme, elle, ne déclenche rien — repeindre un visuel ne concerne pas
       le client. Le format, si : « votre carte est désormais physique » veut
       dire qu'un objet existe (ou n'existe plus), et le client ne doit pas
       l'apprendre en ouvrant par hasard la page de ses cartes.
       Jamais attendue (voir lib/notifications.ts) : une notification perdue
       n'annule pas la mise à jour. */
    if (format !== undefined && format !== card.format) {
      void notifyAccountOwner(
        card.accountId,
        "CARD_STATUS",
        format === "PHYSICAL"
          ? "Votre carte passe en format physique"
          : "Votre carte redevient virtuelle",
        card.last4
          ? `Votre carte se terminant par ${card.last4} est désormais une carte ${libelleFormatCarte(format)}.`
          : `Votre carte est désormais une carte ${libelleFormatCarte(format)}.`,
        "/app/cards.html"
      );
    }

    return reply.send({ message: "Carte mise à jour", card: updated });
  });

  /**
   * SUPPRESSION d'une carte attribuée par erreur.
   *
   * Sûreté comptable : Card ne porte AUCUNE relation vers LedgerEntry ni vers
   * Transfer — c'est une pièce d'identification, pas un support d'écriture.
   * La supprimer ne retire donc pas un centime d'un solde et ne casse aucune
   * clé étrangère. Le grand livre n'est ni lu ni écrit ici.
   *
   * La trace, elle, survit à la carte : le journal d'audit conserve les quatre
   * derniers chiffres, le compte, le statut et la date de demande. Le PAN et le
   * CVV chiffrés, eux, disparaissent avec la ligne — c'est le but.
   */
  app.delete("/api/admin/cards/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const card = await prisma.card.findUnique({
      where: { id },
      include: { account: { select: { id: true, accountNumber: true, userId: true } } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });

    await prisma.card.delete({ where: { id } });

    await logAdminAction(request.auth!.sub, "DELETE_CARD", "Card", id, {
      last4: card.last4,
      accountId: card.accountId,
      numeroCompte: card.account.accountNumber,
      clientId: card.account.userId,
      statutAvantSuppression: card.status,
      gamme: card.tier,
      dateDemande: card.requestedAt.toISOString(),
    });

    notifierTelegram("carte_decision", "Carte SUPPRIMÉE", async () => [
      { label: "Supprimée par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
      { label: "Compte", valeur: compteMasque(card.account.accountNumber) },
      { label: "Carte", valeur: card.last4 ? `•••• ${card.last4}` : "sans numéro enregistré" },
      { label: "Statut avant suppression", valeur: card.status },
    ]);

    return reply.send({
      message: card.last4
        ? `Carte •••• ${card.last4} supprimée. Aucune écriture comptable n'est touchée ; la suppression est inscrite au journal d'audit.`
        : "Carte supprimée. Aucune écriture comptable n'est touchée ; la suppression est inscrite au journal d'audit.",
    });
  });
}
