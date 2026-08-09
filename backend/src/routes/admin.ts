import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma, SECRETS_CLIENT } from "../lib/prisma.js";
import { requireAdmin, hashPassword, verifyPassword } from "../lib/auth.js";
import {
  generateAccountNumber,
  generateCardNumber,
  generateCustomerNumber,
  generateCvv,
  formatCustomerNumber,
  normalizeCustomerNumber,
} from "../lib/identifiers.js";
import { applyManualAdjustment, updateLedgerEntry, deleteLedgerEntry } from "../lib/ledger.js";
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
import { getSiteSetting } from "../lib/siteConfig.js";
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
import { CURRENCY_CODES } from "./adminSite.js";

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

const adminPasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(10, "Le mot de passe administrateur doit faire au moins 10 caractères"),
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
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Le montant doit être strictement positif" });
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
      .refine(
        (d) => d.getFullYear() >= 2000,
        "Date de demande invalide (antérieure à 2000)"
      )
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
    cvv: z.string().refine((v) => /^[0-9]{3,4}$/.test(v), "CVV invalide (3 ou 4 chiffres)").optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: "Aucune modification fournie",
  });

/** Sérialise une écriture pour le journal d'audit (Decimal et Date → chaînes). */
function ledgerSnapshot(entry: {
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

export async function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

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
      return reply.code(400).send({ error: "Le nouveau mot de passe doit être différent de l'actuel." });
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

  app.get("/api/admin/kpi", async () => {
    const [pendingUsers, pendingTransfers, pendingCards, activeUsers, accounts] = await Promise.all([
      prisma.user.count({ where: { status: "PENDING" } }),
      prisma.transfer.count({ where: { status: "PENDING" } }),
      prisma.card.count({ where: { status: "PENDING" } }),
      prisma.user.count({ where: { status: "ACTIVE" } }),
      prisma.account.findMany({ select: { balance: true, currency: true } }),
    ]);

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

    const users = await prisma.user.findMany({
      where: {
        ...(status ? { status: status as never } : {}),
        ...(customerNumber ? { customerNumber } : {}),
      },
      omit: SECRETS_CLIENT,
      include: { accounts: true },
      orderBy: { createdAt: "desc" },
    });
    return users.map((user) => ({
      ...user,
      customerNumberFormate: formatCustomerNumber(user.customerNumber),
    }));
  });

  app.get("/api/admin/users/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({
      where: { id },
      omit: SECRETS_CLIENT,
      include: {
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

  app.post("/api/admin/users/:id/approve", async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (user.status !== "PENDING") {
      return reply.code(409).send({ error: "Ce client n'est pas en attente de validation" });
    }

    // La devise et le pays d'IBAN viennent des réglages de la banque : le compte
    // créé maintenant prend la devise en vigueur maintenant (jamais rétroactif).
    const setting = await getSiteSetting();
    const accountNumber = await generateAccountNumber();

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

    const [, account] = await prisma.$transaction([
      prisma.user.update({
        where: { id },
        data: {
          status: "ACTIVE",
          customerNumber,
          decidedAt: new Date(),
          decidedById: request.auth!.sub,
        },
      }),
      prisma.account.create({
        data: {
          userId: id,
          accountNumber,
          type: "CHECKING",
          currency: setting.defaultCurrency,
          iban,
        },
      }),
    ]);

    await logAdminAction(request.auth!.sub, "APPROVE_USER", "User", id, {
      accountNumber,
      currency: setting.defaultCurrency,
      iban,
    });

    // Point 6 du cahier des charges : toute création de compte donne lieu à une
    // notification de la banque au client. notify() n'échoue jamais — un message
    // perdu ne doit pas annuler une approbation déjà écrite en base.
    await notifyAccountCreated(id, account.accountNumber, account.iban, account.currency);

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
    ]);

    return reply.send({
      message: "Client approuvé",
      account: { ...account, ibanFormate: account.iban ? formatIban(account.iban) : null },
    });
  });

  app.post("/api/admin/users/:id/reject", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reasonSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.code(404).send({ error: "Client introuvable" });
    if (user.status !== "PENDING") {
      return reply.code(409).send({ error: "Ce client n'est pas en attente de validation" });
    }

    await prisma.user.update({
      where: { id },
      data: { status: "REJECTED", decidedAt: new Date(), decidedById: request.auth!.sub },
    });
    await logAdminAction(request.auth!.sub, "REJECT_USER", "User", id, { reason: parsed.data.reason });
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

      /* ── L'IBAN D'UN COMPTE EKBANKING EST UN IBAN QUE LA BANQUE ÉMET ──────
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
            `EKBANKING n'émet pas d'IBAN ${nomDuPays(verdict.pays) ?? verdict.pays} : cet IBAN ne ` +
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
    if (nouvelleDevise === account.currency) {
      return reply.send({
        message: "Ce compte est déjà libellé dans cette devise. Aucun montant n'a été converti.",
        currency: account.currency,
        balance: account.balance,
        conversionAppliquee: false,
      });
    }

    // Changement d'étiquette UNIQUEMENT : les montants du registre et le solde
    // restent identiques au centime près. Aucune conversion, jamais.
    const updated = await prisma.account.update({
      where: { id },
      data: { currency: nouvelleDevise },
    });
    await logAdminAction(request.auth!.sub, "SET_ACCOUNT_CURRENCY", "Account", id, {
      ancienneDevise: account.currency,
      nouvelleDevise,
      soldeInchange: account.balance.toString(),
    });
    return reply.send({
      message: `Devise du compte changée de ${account.currency} en ${nouvelleDevise}. AUCUN montant n'a été converti : le solde et l'historique gardent exactement les mêmes valeurs, seule l'étiquette de devise change.`,
      ancienneDevise: account.currency,
      currency: updated.currency,
      balance: updated.balance,
      conversionAppliquee: false,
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
    return prisma.transfer.findMany({
      where: status ? { status: status as never } : undefined,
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

    await logAdminAction(request.auth!.sub, "BLOCK_TRANSFER", "Transfer", id, { reason: parsed.data.reason });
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
  app.get("/api/admin/cards", async (request) => {
    const { status } = request.query as { status?: string };
    return prisma.card.findMany({
      where: status ? { status: status as never } : undefined,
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
      return reply.code(409).send({ error: "Cette carte n'est pas en attente de validation" });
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
      message: "Carte activée. Le titulaire peut désormais consulter son numéro et son CVV depuis son espace client.",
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
      return reply.code(409).send({ error: "Cette carte n'est pas en attente de validation" });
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
    await logAdminAction(request.auth!.sub, "REJECT_CARD", "Card", id, { reason: parsed.data.reason });
    notifierTelegram("carte_decision", "Demande de carte REJETÉE", async () => [
      { label: "Décidé par", valeur: await nomAdmin(request.auth!.sub) },
      { label: "Client", valeur: (await titulaireDuCompte(card.accountId)).nom },
      { label: "Motif", valeur: parsed.data.reason },
    ]);
    return reply.send({ message: "Demande de carte rejetée" });
  });

  app.post("/api/admin/cards/:id/toggle-block", async (request, reply) => {
    const { id } = request.params as { id: string };
    const card = await prisma.card.findUnique({
      where: { id },
      include: { account: { select: { status: true, user: { select: { status: true } } } } },
    });
    if (!card) return reply.code(404).send({ error: "Carte introuvable" });
    if (card.status !== "ACTIVE" && card.status !== "BLOCKED") {
      return reply.code(409).send({ error: "Seule une carte active ou bloquée peut changer d'état" });
    }

    /* La clôture DÉSACTIVE les cartes en POSANT l'état BLOCKED (routes/
       closure.ts). Ce bouton, lui, BASCULE : un second clic les aurait toutes
       réactivées sur un compte — ou un titulaire — clos. Le refus est dans la
       route, pas seulement dans l'écran. */
    if (card.account.status === "CLOSED" || card.account.user.status === "CLOSED") {
      return reply.code(409).send({
        error:
          card.account.status === "CLOSED"
            ? "Le compte de cette carte est clôturé : la carte reste désactivée."
            : "La relation de ce titulaire est clôturée : ses cartes restent désactivées.",
      });
    }

    const nextStatus = card.status === "ACTIVE" ? "BLOCKED" : "ACTIVE";
    await prisma.card.update({ where: { id }, data: { status: nextStatus } });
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
        format === "PHYSICAL" ? "Votre carte passe en format physique" : "Votre carte redevient virtuelle",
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
