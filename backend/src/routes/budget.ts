/**
 * Pack 4 — Budget : catégories, règles d'auto-catégorisation, plafonds,
 * résumé mensuel et export CSV.
 *
 * Toutes les routes sont NOMINATIVES au titulaire : on filtre systématiquement
 * par request.auth!.sub, aucune ressource d'un autre client ne peut être lue
 * ou modifiée via ces endpoints. Les montants des plafonds sont en centimes
 * (Integer PostgreSQL).
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { requireClient } from "../lib/auth.js";

/* Couleur acceptée : soit un hex #RRGGBB, soit une chaîne courte lisible
   (nom de token CSS). On refuse les valeurs > 32 car la colonne est VARCHAR(32). */
const colorSchema = z
  .string()
  .trim()
  .max(32)
  .regex(
    /^(#[0-9a-fA-F]{6}|[a-zA-Z][a-zA-Z0-9-]*)$/u,
    "Couleur invalide : #RRGGBB ou nom de token CSS."
  );

const CATEGORY_KINDS = ["EXPENSE", "INCOME"] as const;
const categoryCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  color: colorSchema.optional(),
  icon: z.string().trim().max(40).optional(),
  kind: z.enum(CATEGORY_KINDS).optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});
const categoryUpdateSchema = categoryCreateSchema.partial();

const ruleSchema = z.object({
  categoryId: z.string().uuid(),
  keyword: z.string().trim().min(1).max(80),
});

const budgetSchema = z.object({
  categoryId: z.string().uuid(),
  capCents: z.number().int().min(0).max(10_000_000_00), // 10 M dans la devise
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}$/, "Mois attendu au format AAAA-MM")
    .nullable()
    .optional(),
});

export async function budgetRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireClient);

  /* ──────────────────────────────── CATÉGORIES ──────────────────────────── */

  app.get("/api/client/categories", async (request) => {
    return prisma.category.findMany({
      where: { userId: request.auth!.sub },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
  });

  app.post("/api/client/categories", async (request, reply) => {
    const parsed = categoryCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const cat = await prisma.category.create({
        data: {
          userId: request.auth!.sub,
          name: parsed.data.name,
          color: parsed.data.color ?? "#64748b",
          icon: parsed.data.icon,
          kind: parsed.data.kind ?? "EXPENSE",
          sortOrder: parsed.data.sortOrder ?? 0,
        },
      });
      return reply.code(201).send(cat);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return reply.code(409).send({ error: "Vous avez déjà une catégorie du même nom." });
      }
      throw err;
    }
  });

  app.patch("/api/client/categories/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = categoryUpdateSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const existing = await prisma.category.findFirst({
      where: { id, userId: request.auth!.sub },
    });
    if (!existing) return reply.code(404).send({ error: "Catégorie introuvable." });
    try {
      const cat = await prisma.category.update({ where: { id }, data: parsed.data });
      return cat;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return reply.code(409).send({ error: "Une autre catégorie porte déjà ce nom." });
      }
      throw err;
    }
  });

  app.delete("/api/client/categories/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.category.findFirst({
      where: { id, userId: request.auth!.sub },
    });
    if (!existing) return reply.code(404).send({ error: "Catégorie introuvable." });
    /* Les LedgerEntry liées perdent leur categoryId (ON DELETE SET NULL) :
       on NE veut pas effacer des lignes du grand livre pour un ménage dans
       le budget. Les rules et budgets associés tombent en cascade. */
    await prisma.category.delete({ where: { id } });
    return reply.code(204).send();
  });

  /* ──────────────────────────────── RÈGLES ──────────────────────────────── */

  app.get("/api/client/category-rules", async (request) => {
    return prisma.categoryRule.findMany({
      where: { userId: request.auth!.sub },
      orderBy: { createdAt: "desc" },
      include: { category: { select: { id: true, name: true, color: true } } },
    });
  });

  app.post("/api/client/category-rules", async (request, reply) => {
    const parsed = ruleSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const cat = await prisma.category.findFirst({
      where: { id: parsed.data.categoryId, userId: request.auth!.sub },
    });
    if (!cat) return reply.code(404).send({ error: "Catégorie introuvable." });
    const rule = await prisma.categoryRule.create({
      data: {
        userId: request.auth!.sub,
        categoryId: parsed.data.categoryId,
        keyword: parsed.data.keyword.toLowerCase(),
      },
    });
    return reply.code(201).send(rule);
  });

  app.delete("/api/client/category-rules/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const r = await prisma.categoryRule.deleteMany({
      where: { id, userId: request.auth!.sub },
    });
    if (r.count === 0) return reply.code(404).send({ error: "Règle introuvable." });
    return reply.code(204).send();
  });

  /* ─────────────────────────────── PLAFONDS ─────────────────────────────── */

  app.get("/api/client/monthly-budgets", async (request) => {
    return prisma.monthlyBudget.findMany({
      where: { userId: request.auth!.sub },
      include: { category: { select: { id: true, name: true, color: true } } },
    });
  });

  app.put("/api/client/monthly-budgets", async (request, reply) => {
    /* Pose ou met à jour un plafond. month omis OU null = plafond permanent.
       Pas d'upsert Prisma ici parce que la colonne `month` est nullable, et
       Prisma ne supporte pas une null-safe comparison dans les unique keys
       composites : on fait findFirst → update/create à la main. */
    const parsed = budgetSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const cat = await prisma.category.findFirst({
      where: { id: parsed.data.categoryId, userId: request.auth!.sub },
      select: { id: true },
    });
    if (!cat) return reply.code(404).send({ error: "Catégorie introuvable." });
    const month = parsed.data.month ?? null;
    const existing = await prisma.monthlyBudget.findFirst({
      where: { userId: request.auth!.sub, categoryId: parsed.data.categoryId, month },
      select: { id: true },
    });
    if (existing) {
      return prisma.monthlyBudget.update({
        where: { id: existing.id },
        data: { capCents: parsed.data.capCents },
      });
    }
    return prisma.monthlyBudget.create({
      data: {
        userId: request.auth!.sub,
        categoryId: parsed.data.categoryId,
        capCents: parsed.data.capCents,
        month,
      },
    });
  });

  app.delete("/api/client/monthly-budgets/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const r = await prisma.monthlyBudget.deleteMany({
      where: { id, userId: request.auth!.sub },
    });
    if (r.count === 0) return reply.code(404).send({ error: "Plafond introuvable." });
    return reply.code(204).send();
  });

  /* ────────────────────────────── CATÉGORISATION ────────────────────────── */

  /* Reclasser une ligne du grand livre a posteriori. Garde-fou : la ligne
     doit appartenir à un compte du titulaire. */
  const assignSchema = z.object({ categoryId: z.string().uuid().nullable() });
  app.patch("/api/client/ledger-entries/:id/category", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = assignSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const entry = await prisma.ledgerEntry.findFirst({
      where: { id, account: { userId: request.auth!.sub } },
      select: { id: true },
    });
    if (!entry) return reply.code(404).send({ error: "Opération introuvable." });

    if (parsed.data.categoryId) {
      const cat = await prisma.category.findFirst({
        where: { id: parsed.data.categoryId, userId: request.auth!.sub },
        select: { id: true },
      });
      if (!cat) return reply.code(404).send({ error: "Catégorie introuvable." });
    }

    await prisma.ledgerEntry.update({
      where: { id },
      data: { categoryId: parsed.data.categoryId },
    });
    return reply.code(204).send();
  });

  /* ─────────────────────────────── RÉSUMÉ ───────────────────────────────── */

  /* GET /api/client/budget/summary?month=AAAA-MM
     Rend : pour chaque catégorie EXPENSE du titulaire, total dépensé dans le
     mois, plafond s'il existe, et pourcentage. Plus un tableau 12-mois pour
     la courbe d'évolution. */
  app.get("/api/client/budget/summary", async (request, reply) => {
    const q = request.query as { month?: string };
    const month = q.month && /^\d{4}-\d{2}$/.test(q.month) ? q.month : nowMonth();

    const userId = request.auth!.sub;
    const [debutMois, finMois] = bornesMois(month);
    const accounts = await prisma.account.findMany({
      where: { userId },
      select: { id: true },
    });
    const accountIds = accounts.map((a) => a.id);

    const [categories, debits, budgets] = await Promise.all([
      prisma.category.findMany({
        where: { userId },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.ledgerEntry.groupBy({
        by: ["categoryId"],
        where: {
          accountId: { in: accountIds },
          type: "DEBIT",
          createdAt: { gte: debutMois, lt: finMois },
        },
        _sum: { amount: true },
      }),
      prisma.monthlyBudget.findMany({
        where: { userId, OR: [{ month }, { month: null }] },
      }),
    ]);

    const parCategorie = new Map<string | null, number>();
    for (const d of debits) {
      parCategorie.set(d.categoryId, Number(d._sum.amount ?? 0));
    }
    /* Plafond effectif : spécifique au mois si présent, sinon le permanent
       (month=null). Un plafond spécifique vaut toujours priorité. */
    const budgetFor = (catId: string) => {
      const specifique = budgets.find((b) => b.categoryId === catId && b.month === month);
      if (specifique) return specifique.capCents;
      const permanent = budgets.find((b) => b.categoryId === catId && b.month === null);
      return permanent?.capCents ?? null;
    };

    const nonCategorise = parCategorie.get(null) ?? 0;
    const items = categories
      .filter((c) => c.kind === "EXPENSE")
      .map((c) => {
        const depense = parCategorie.get(c.id) ?? 0;
        const cap = budgetFor(c.id);
        return {
          id: c.id,
          name: c.name,
          color: c.color,
          icon: c.icon,
          depenseTotal: depense,
          capCents: cap,
          /* Pourcentage d'utilisation du plafond (0 à 200+). > 100 = dépassement.
             Null si pas de plafond posé. */
          utilisationPct: cap && cap > 0 ? Math.round((depense * 100 * 100) / cap) : null,
        };
      });

    /* Série 12 mois : total des DÉBITS par mois, utile pour un graphique en
       barres « j'ai dépensé combien chaque mois ? ». On utilise une
       aggregation SQL brute qui tient en une requête. */
    const douzeMoisRaw = await prisma.$queryRaw<
      Array<{ month: string; total: Prisma.Decimal | number }>
    >`
      SELECT
        TO_CHAR("createdAt", 'YYYY-MM') AS "month",
        SUM("amount")::numeric AS total
      FROM "LedgerEntry"
      WHERE "accountId" = ANY (${accountIds}::text[])
        AND "type" = 'DEBIT'
        AND "createdAt" >= NOW() - INTERVAL '12 months'
      GROUP BY 1
      ORDER BY 1 ASC
    `;
    const douzeMois = douzeMoisRaw.map((r) => ({
      month: r.month,
      total: Number(r.total ?? 0),
    }));

    return reply.send({
      month,
      items,
      nonCategorise,
      serieMensuelle: douzeMois,
    });
  });

  /* ────────────────────────────────── CSV ───────────────────────────────── */

  app.get("/api/client/ledger-entries.csv", async (request, reply) => {
    const q = request.query as { from?: string; to?: string };
    const userId = request.auth!.sub;
    const where: Prisma.LedgerEntryWhereInput = { account: { userId } };
    if (q.from || q.to) {
      where.createdAt = {};
      if (q.from) (where.createdAt as Prisma.DateTimeFilter).gte = new Date(q.from);
      if (q.to) (where.createdAt as Prisma.DateTimeFilter).lte = new Date(q.to);
    }
    const rows = await prisma.ledgerEntry.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: {
        account: { select: { accountNumber: true, currency: true } },
        category: { select: { name: true } },
      },
      take: 10_000, // garde-fou raisonnable pour un export client
    });

    const esc = (v: unknown): string => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      /* Préfixe anti formule-injection : une cellule qui commence par
         = + - @ est traitée comme une formule dans Excel/Numbers. Ce
         préfixe neutralise sans altérer l'affichage visible. */
      const safe = /^[=+\-@]/.test(s) ? "'" + s : s;
      return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const lignes = [
      ["Date", "Compte", "Devise", "Type", "Montant", "Solde après", "Note", "Catégorie"].join(";"),
      ...rows.map((r) =>
        [
          r.createdAt.toISOString(),
          r.account.accountNumber,
          r.account.currency,
          r.type,
          r.amount.toString(),
          r.balanceAfter.toString(),
          r.note ?? "",
          r.category?.name ?? "",
        ]
          .map(esc)
          .join(";")
      ),
    ];
    /* BOM UTF-8 pour qu'Excel sous Windows interprète bien les accents. */
    const csv = "﻿" + lignes.join("\n");
    const filename = `ekbanking-operations-${new Date().toISOString().slice(0, 10)}.csv`;
    reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="${filename}"`)
      .send(csv);
  });
}

/* ─────────────────────────────── HELPERS ──────────────────────────────── */

function nowMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function bornesMois(month: string): [Date, Date] {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return [new Date(y, m - 1, 1), new Date(y, m, 1)];
}

/* ───────────────────────── AUTO-CATÉGORISATION ─────────────────────────
   Appelé par le code d'écriture de LedgerEntry : essaie de classer une
   ligne nouvellement créée en fonction des règles du propriétaire du compte.
   Pas d'exception remontée : échec = ligne non catégorisée.
   ─────────────────────────────────────────────────────────────────────── */

export async function appliquerReglesCategorisation(entryId: string): Promise<void> {
  try {
    const entry = await prisma.ledgerEntry.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        note: true,
        categoryId: true,
        account: { select: { userId: true } },
      },
    });
    if (!entry || entry.categoryId || !entry.note) return;
    const noteLc = entry.note.toLowerCase();

    const rules = await prisma.categoryRule.findMany({
      where: { userId: entry.account.userId },
      select: { keyword: true, categoryId: true },
    });
    const match = rules.find((r) => noteLc.includes(r.keyword));
    if (!match) return;
    await prisma.ledgerEntry.update({
      where: { id: entry.id },
      data: { categoryId: match.categoryId },
    });
  } catch {
    /* On n'interrompt jamais une écriture au grand livre pour une erreur
       de catégorisation : la ligne reste simplement non classée. */
  }
}
