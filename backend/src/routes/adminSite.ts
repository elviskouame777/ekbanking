import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { requireAdmin } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { getSiteSetting, SINGLETON_ID } from "../lib/siteConfig.js";
import { storeUpload, deleteUploadFile, UploadError, MAX_UPLOAD_BYTES } from "../lib/uploads.js";
import { SUPPORTED_IBAN_COUNTRIES } from "../lib/iban.js";

/**
 * Devises proposées à l'admin. Ce sont des ÉTIQUETTES : EKBANKING ne convertit
 * jamais un montant d'une devise à l'autre, ni à la création ni au changement.
 */
export const SUPPORTED_CURRENCIES = [
  { code: "XOF", libelle: "Franc CFA (UEMOA)", symbole: "F CFA" },
  { code: "XAF", libelle: "Franc CFA (CEMAC)", symbole: "FCFA" },
  { code: "EUR", libelle: "Euro", symbole: "€" },
  { code: "USD", libelle: "Dollar américain", symbole: "$" },
  { code: "MAD", libelle: "Dirham marocain", symbole: "DH" },
  { code: "GBP", libelle: "Livre sterling", symbole: "£" },
  { code: "CHF", libelle: "Franc suisse", symbole: "CHF" },
  { code: "CAD", libelle: "Dollar canadien", symbole: "$ CA" },
  { code: "NGN", libelle: "Naira nigérian", symbole: "₦" },
  { code: "GHS", libelle: "Cedi ghanéen", symbole: "₵" },
  { code: "TND", libelle: "Dinar tunisien", symbole: "DT" },
  { code: "DZD", libelle: "Dinar algérien", symbole: "DA" },
] as const;

export const CURRENCY_CODES: string[] = SUPPORTED_CURRENCIES.map((c) => c.code);

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .transform((v) => v.trim())
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional();

const settingsSchema = z.object({
  brandPrefix: z.string().min(1).max(20).optional(),
  brandSuffix: z.string().max(20).optional(),
  tagline: z.string().min(1).max(160).optional(),
  logoUrl: nullableText(300),
  cardLogoUrl: nullableText(300),
  faviconUrl: nullableText(300),
  heroTitle: z.string().min(1).max(220).optional(),
  heroSubtitle: z.string().min(1).max(400).optional(),
  footerText: z.string().min(1).max(400).optional(),
  legalNotice: z.string().min(1).max(1200).optional(),
  contactEmail: nullableText(160),
  contactPhone: nullableText(60),
  contactAddress: nullableText(240),
  /// Devise des comptes créés ENSUITE. N'affecte aucun compte existant.
  defaultCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => CURRENCY_CODES.includes(c), "Devise non prise en charge")
    .optional(),
  /// Pays utilisé pour fabriquer les IBAN (clé mod-97 valide).
  ibanCountry: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => SUPPORTED_IBAN_COUNTRIES.includes(c), "Pays IBAN non pris en charge")
    .optional(),
  /// Préfixe des numéros de compte (« EK » → EK1234567890). Appliqué aux comptes
  /// créés ENSUITE : renuméroter l'existant casserait les bénéficiaires enregistrés
  /// et les notes du registre qui citent ces numéros.
  accountPrefix: z
    .string()
    .trim()
    .toUpperCase()
    .refine((v) => /^[A-Z]{2,6}$/.test(v), "Le préfixe doit contenir 2 à 6 lettres (A-Z), sans chiffre ni espace")
    .optional(),
});

const slideSchema = z.object({
  imageUrl: nullableText(300),
  eyebrow: nullableText(60),
  title: z.string().min(1).max(180),
  subtitle: nullableText(400),
  ctaLabel: nullableText(60),
  ctaHref: nullableText(300),
  position: z.number().int().min(0).max(999).optional(),
  active: z.boolean().optional(),
});

const imageSchema = z.object({
  section: z.string().min(1).max(40).optional(),
  imageUrl: z.string().min(1).max(300),
  alt: z.string().max(200).optional(),
  caption: nullableText(200),
  position: z.number().int().min(0).max(999).optional(),
  active: z.boolean().optional(),
});

export async function adminSiteRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);

  // ── Réglages généraux ──────────────────────────────────
  app.get("/api/admin/site/settings", async () => getSiteSetting());

  /** Référentiel pour les listes déroulantes de l'admin (devises + pays d'IBAN). */
  app.get("/api/admin/site/currencies", async () => ({
    devises: SUPPORTED_CURRENCIES,
    paysIban: SUPPORTED_IBAN_COUNTRIES,
    note: "Le changement de devise ne convertit aucun montant : c'est une étiquette, pas un taux de change.",
  }));

  app.put("/api/admin/site/settings", async (request, reply) => {
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const avant = await getSiteSetting(); // garantit l'existence de la ligne
    const updated = await prisma.siteSetting.update({
      where: { id: SINGLETON_ID },
      data: { ...parsed.data, updatedById: request.auth!.sub },
    });
    await logAdminAction(request.auth!.sub, "UPDATE_SITE_SETTINGS", "SiteSetting", SINGLETON_ID, {
      champs: Object.keys(parsed.data),
      ...(parsed.data.accountPrefix !== undefined
        ? { ancienPrefixeCompte: avant.accountPrefix, nouveauPrefixeCompte: parsed.data.accountPrefix }
        : {}),
    });

    // Le changement de préfixe ne vaut QUE pour les comptes futurs : on le dit
    // explicitement pour qu'aucun administrateur n'attende une renumérotation.
    const prefixeChange =
      parsed.data.accountPrefix !== undefined && parsed.data.accountPrefix !== avant.accountPrefix;

    return {
      ...updated,
      ...(prefixeChange
        ? {
            message:
              `Préfixe des numéros de compte changé de « ${avant.accountPrefix} » en « ${updated.accountPrefix} ». ` +
              `Ce préfixe s'applique UNIQUEMENT aux comptes créés ensuite : aucun compte existant n'est renuméroté ` +
              `(les bénéficiaires enregistrés et les notes du registre citent les anciens numéros).`,
            accountPrefixApplique: "COMPTES_FUTURS_UNIQUEMENT",
          }
        : {}),
    };
  });

  // ── Diapositives du hero ───────────────────────────────
  app.get("/api/admin/site/slides", async () =>
    prisma.heroSlide.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }] })
  );

  app.post("/api/admin/site/slides", async (request, reply) => {
    const parsed = slideSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const last = await prisma.heroSlide.findFirst({ orderBy: { position: "desc" } });
    const slide = await prisma.heroSlide.create({
      data: { ...parsed.data, position: parsed.data.position ?? (last ? last.position + 1 : 0) },
    });
    await logAdminAction(request.auth!.sub, "CREATE_HERO_SLIDE", "HeroSlide", slide.id);
    return reply.code(201).send(slide);
  });

  app.put("/api/admin/site/slides/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = slideSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const existing = await prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Diapositive introuvable" });

    const slide = await prisma.heroSlide.update({ where: { id }, data: parsed.data });
    await logAdminAction(request.auth!.sub, "UPDATE_HERO_SLIDE", "HeroSlide", id);
    return slide;
  });

  app.delete("/api/admin/site/slides/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.heroSlide.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Diapositive introuvable" });

    await prisma.heroSlide.delete({ where: { id } });
    await logAdminAction(request.auth!.sub, "DELETE_HERO_SLIDE", "HeroSlide", id);
    return { message: "Diapositive supprimée" };
  });

  // ── Images de section ──────────────────────────────────
  app.get("/api/admin/site/images", async (request) => {
    const { section } = request.query as { section?: string };
    return prisma.siteImage.findMany({
      where: section ? { section } : undefined,
      orderBy: [{ section: "asc" }, { position: "asc" }, { id: "asc" }],
    });
  });

  app.post("/api/admin/site/images", async (request, reply) => {
    const parsed = imageSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const section = parsed.data.section ?? "gallery";
    const last = await prisma.siteImage.findFirst({
      where: { section },
      orderBy: { position: "desc" },
    });
    const image = await prisma.siteImage.create({
      data: {
        ...parsed.data,
        section,
        position: parsed.data.position ?? (last ? last.position + 1 : 0),
      },
    });
    await logAdminAction(request.auth!.sub, "CREATE_SITE_IMAGE", "SiteImage", image.id);
    return reply.code(201).send(image);
  });

  app.put("/api/admin/site/images/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = imageSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

    const existing = await prisma.siteImage.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Image introuvable" });

    const image = await prisma.siteImage.update({ where: { id }, data: parsed.data });
    await logAdminAction(request.auth!.sub, "UPDATE_SITE_IMAGE", "SiteImage", id);
    return image;
  });

  app.delete("/api/admin/site/images/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.siteImage.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Image introuvable" });

    await prisma.siteImage.delete({ where: { id } });
    await logAdminAction(request.auth!.sub, "DELETE_SITE_IMAGE", "SiteImage", id);
    return { message: "Image supprimée" };
  });

  // ── Médiathèque ────────────────────────────────────────
  app.get("/api/admin/site/media", async () =>
    prisma.mediaAsset.findMany({ orderBy: { uploadedAt: "desc" }, take: 200 })
  );

  app.post("/api/admin/site/media", async (request, reply) => {
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: "Envoi multipart attendu (champ « file »)." });
    }
    const file = await request.file({ limits: { fileSize: MAX_UPLOAD_BYTES } });
    if (!file) return reply.code(400).send({ error: "Aucun fichier reçu." });

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_UPLOAD_BYTES / 1024 / 1024} Mo).` });
    }
    if (file.file.truncated) {
      return reply
        .code(413)
        .send({ error: `Fichier trop volumineux (max ${MAX_UPLOAD_BYTES / 1024 / 1024} Mo).` });
    }

    try {
      const stored = await storeUpload(file.filename, file.mimetype, buffer);
      const asset = await prisma.mediaAsset.create({
        data: {
          filename: stored.filename,
          url: stored.url,
          mimeType: file.mimetype,
          sizeBytes: stored.sizeBytes,
          uploadedById: request.auth!.sub,
        },
      });
      await logAdminAction(request.auth!.sub, "UPLOAD_MEDIA", "MediaAsset", asset.id, {
        filename: stored.filename,
      });
      return reply.code(201).send(asset);
    } catch (err) {
      if (err instanceof UploadError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.delete("/api/admin/site/media/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const asset = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!asset) return reply.code(404).send({ error: "Média introuvable" });

    // Refuse la suppression tant que le média est référencé quelque part.
    const [slides, images, setting] = await Promise.all([
      prisma.heroSlide.count({ where: { imageUrl: asset.url } }),
      prisma.siteImage.count({ where: { imageUrl: asset.url } }),
      getSiteSetting(),
    ]);
    const usedInBranding = [setting.logoUrl, setting.cardLogoUrl, setting.faviconUrl].includes(
      asset.url
    );
    if (slides > 0 || images > 0 || usedInBranding) {
      return reply.code(409).send({
        error: "Ce média est encore utilisé sur le site. Retirez-le d'abord de son emplacement.",
        utilisePar: { diapositives: slides, images: images, identite: usedInBranding },
      });
    }

    await prisma.mediaAsset.delete({ where: { id } });
    await deleteUploadFile(asset.url);
    await logAdminAction(request.auth!.sub, "DELETE_MEDIA", "MediaAsset", id, {
      filename: asset.filename,
    });
    return { message: "Média supprimé" };
  });
}
