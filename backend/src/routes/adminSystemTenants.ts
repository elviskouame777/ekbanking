import type { FastifyInstance } from "fastify";
import { z } from "zod";
import crypto from "node:crypto";
import { resolve4 } from "node:dns/promises";
import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma.js";
import { requireAdmin, requireAdminSudo } from "../lib/auth.js";
import { logAdminAction } from "../lib/audit.js";
import { PrivateFileError } from "../lib/privateFiles.js";
import {
  ArchiveError,
  MAX_ARCHIVE_BYTES,
  composerArchive,
  importerArchive,
  ouvrirArchive,
  scellerArchive,
} from "../lib/transfertBanque.js";
import { THEME_PRESETS_AUTORISES } from "../lib/siteConfig.js";
import { CURRENCY_CODES, LANGUES_SITE } from "../lib/devises.js";
import {
  INSTANCE_ID,
  SELECTION_BANQUE,
  adressePrincipale,
  normaliserDomaine,
  oublierBanques,
  urlDeBanque,
} from "../lib/banques.js";

/**
 * MULTI-BANQUES — RÉSERVÉ AUX SUPERADMIN.
 *
 * Deux domaines dans ce fichier :
 *   1. CRUD des banques (table Bank) — identité, branding, slug
 *   2. CRUD des admins (table AdminUser) — créer, lister, affilier, suspendre,
 *      supprimer, réinitialiser le mot de passe
 *
 * CE QUE CETTE PR NE FAIT PAS
 *
 *   Le FILTRAGE des listings clients par banque arrive dans la PR suivante
 *   (User.bankId + where injecté dans chaque route admin). Ici, l'affiliation
 *   est juste stockée : un ADMIN affilié à la banque X voit encore TOUS les
 *   clients du système jusqu'à la PR B. Volontaire : limiter la surface de
 *   la review.
 *
 * SUDO OBLIGATOIRE. Le mode sudo (TOTP + sudo-token 5 min) protège ces routes
 * parce qu'une session admin volée ne doit jamais pouvoir créer un admin
 * complice sans re-authentification forte.
 *
 * GARDE-FOUS DE SÉCURITÉ
 *   · On ne supprime pas son propre compte (verrouillerait l'opération)
 *   · On ne rétrograde pas le DERNIER SUPERADMIN (idem)
 *   · On ne supprime pas une banque qui a encore des admins affiliés
 *   · Les mots de passe temporaires sont RENVOYÉS UNE SEULE FOIS dans la
 *     réponse de création/reset — pas stockés en clair, pas re-consultables
 */

/** Logo et favicon d'une banque : une image de la médiathèque, jamais une adresse quelconque. */
async function logoInconnu(url: string | null | undefined): Promise<boolean> {
  if (!url) return false;
  const media = await prisma.mediaAsset.findUnique({ where: { url }, select: { mimeType: true } });
  return !media?.mimeType.startsWith("image/");
}

/** Slug URL-safe : minuscules, chiffres, tirets. Jamais vide. Entre 2 et 48 chars. */
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COULEUR_HEX = /^#[0-9A-Fa-f]{6}$/;

const corpsBanqueCreation = z.object({
  slug: z.string().regex(SLUG_REGEX).min(2).max(48),
  name: z.string().min(1).max(120),
  brandPrefix: z.string().max(60).optional(),
  brandSuffix: z.string().max(60).optional(),
  primaryColor: z.string().regex(COULEUR_HEX).optional(),
  secondaryColor: z.string().regex(COULEUR_HEX).optional(),
  notes: z.string().max(2000).optional(),
  /** Vide ou null : la banque reste sur son sous-domaine. */
  domain: z.string().max(253).nullable().optional(),
  themePreset: z.enum(THEME_PRESETS_AUTORISES).optional(),
  /** Image de la médiathèque. Null : logo généré aux couleurs de la banque. */
  logoUrl: z.string().max(300).nullable().optional(),
  /** Image de la médiathèque. Null : le logo sert d'icône d'onglet. */
  faviconUrl: z.string().max(300).nullable().optional(),
  /** Null : langue de la plateforme. */
  language: z.enum(LANGUES_SITE).nullable().optional(),
  languageChoice: z.boolean().optional(),
  /** Null : devise de la plateforme. */
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .refine((c) => CURRENCY_CODES.includes(c), "Devise non prise en charge")
    .nullable()
    .optional(),
});

const corpsBanquePatch = corpsBanqueCreation.partial();

const corpsAdminCreation = z.object({
  email: z.string().email().max(120),
  name: z.string().min(1).max(120),
  role: z.enum(["ADMIN", "SUPERADMIN"]).default("ADMIN"),
  bankId: z.string().uuid().nullable().optional(),
});

const corpsAdminPatch = z.object({
  name: z.string().min(1).max(120).optional(),
  role: z.enum(["ADMIN", "SUPERADMIN"]).optional(),
  bankId: z.string().uuid().nullable().optional(),
  suspended: z.boolean().optional(),
});

/**
 * Domaine propre saisi → forme enregistrée. `undefined` = champ non fourni,
 * `null` = pas de domaine propre ; une erreur explique ce qui ne va pas.
 */
export function lireDomaine(brut: string | null | undefined): {
  domaine?: string | null;
  erreur?: string;
} {
  if (brut === undefined) return {};
  if (brut === null || !brut.trim()) return { domaine: null };
  const domaine = normaliserDomaine(brut);
  if (!domaine) return { erreur: "Nom de domaine invalide. Exemple : banque-acme.com" };
  const principale = adressePrincipale();
  if (principale && (domaine === principale.hote || domaine.endsWith(`.${principale.hote}`))) {
    return {
      erreur:
        `${domaine} fait partie du domaine principal : laissez ce champ vide, ` +
        "la banque a déjà son sous-domaine.",
    };
  }
  return { domaine };
}

/** Banque enrichie de ses adresses, telle que la page du super admin l'affiche. */
function avecAdresses<T extends { slug: string; domain: string | null }>(banque: T) {
  const principale = adressePrincipale();
  return {
    ...banque,
    url: urlDeBanque(banque),
    sousDomaine: principale ? `${banque.slug}.${principale.hote}` : null,
  };
}

/** Un domaine posé sur une banque figure toujours dans la liste du super admin. */
async function inscrireDomaine(host: string): Promise<void> {
  await prisma.domain.upsert({ where: { host }, create: { host }, update: {} });
}

/** Adresses IPv4 d'un nom. Vide s'il n'est pas encore pointé. */
async function adressesIp(hote: string): Promise<string[]> {
  return resolve4(hote).catch(() => []);
}

/**
 * Un nom pris au hasard sous le domaine principal arrive-t-il sur ce serveur ?
 * Si oui, l'enregistrement « * » est posé : chaque nouvelle banque a son adresse
 * sans rien régler. NULL tant que le domaine principal n'est pas connu.
 */
async function reglageSousDomaines() {
  const principale = adressePrincipale();
  if (!principale) return { sousDomainesPrets: null, adresseServeur: null };
  const [ici, essai] = await Promise.all([
    adressesIp(principale.hote),
    adressesIp(`verification-${crypto.randomBytes(4).toString("hex")}.${principale.hote}`),
  ]);
  return {
    sousDomainesPrets: essai.some((ip) => ici.includes(ip)),
    adresseServeur: ici[0] ?? null,
  };
}

/**
 * L'adresse d'une banque arrive-t-elle bien sur CETTE installation ? On appelle
 * son /api/instance : même identifiant et même banque = en ligne. EKPanel
 * répond « pro-requis » quand le domaine dépasse l'offre gratuite.
 */
async function etatAdresse(url: string, slug: string): Promise<string> {
  try {
    const reponse = await fetch(`${url}/api/instance`, {
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
    if (reponse.headers.get("x-ekpanel") === "pro-requis") return "pro";
    const recu = (await reponse.json().catch(() => null)) as {
      instance?: string;
      banque?: string | null;
    } | null;
    if (recu?.instance !== INSTANCE_ID) return "ailleurs";
    return recu.banque === slug ? "en-ligne" : "nom-perdu";
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    return code === "ENOTFOUND" ? "dns" : "injoignable";
  }
}

/** Vérifie que l'appelant est SUPERADMIN. Renvoie 403 sinon. */
async function garantirSuperAdmin(
  adminId: string,
  reply: import("fastify").FastifyReply
): Promise<boolean> {
  const admin = await prisma.adminUser.findUnique({
    where: { id: adminId },
    select: { role: true },
  });
  if (!admin || admin.role !== "SUPERADMIN") {
    reply.code(403).send({ error: "Réservé aux SUPERADMIN." });
    return false;
  }
  return true;
}

/** Génère un mot de passe temporaire robuste (24 chars hex). */
function motDePasseTemporaire(): string {
  return crypto.randomBytes(12).toString("hex");
}

/** Compte le nombre d'ADMIN avec role=SUPERADMIN non suspendus. */
async function nombreDeSuperadminsActifs(): Promise<number> {
  return prisma.adminUser.count({
    where: { role: "SUPERADMIN", suspendedAt: null },
  });
}

export async function adminSystemTenantsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAdmin);
  app.addHook("preHandler", requireAdminSudo);

  /* ─────────────────────── BANQUES ─────────────────────── */

  app.get("/api/admin/system/banks", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const banques = await prisma.bank.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        slug: true,
        name: true,
        brandPrefix: true,
        brandSuffix: true,
        primaryColor: true,
        secondaryColor: true,
        domain: true,
        themePreset: true,
        logoUrl: true,
        faviconUrl: true,
        language: true,
        languageChoice: true,
        currency: true,
        notes: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { admins: true, users: true } },
      },
    });
    return {
      banks: banques.map(avecAdresses),
      /** Clients rattachés à aucune banque : ceux de la banque principale. */
      sansBanque: await prisma.user.count({ where: { bankId: null } }),
      domainePrincipal: adressePrincipale()?.hote ?? null,
      ...(await reglageSousDomaines()),
    };
  });

  app.post("/api/admin/system/banks", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const parse = corpsBanqueCreation.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.flatten() });
    }
    const existe = await prisma.bank.findUnique({ where: { slug: parse.data.slug } });
    if (existe) {
      return reply.code(409).send({ error: "Slug déjà utilisé par une autre banque." });
    }
    if (parse.data.slug === "www") {
      return reply
        .code(400)
        .send({ error: "« www » est réservé : choisissez un autre identifiant." });
    }
    const { domaine, erreur } = lireDomaine(parse.data.domain);
    if (erreur) return reply.code(400).send({ error: erreur });
    if (domaine && (await prisma.bank.findUnique({ where: { domain: domaine } }))) {
      return reply.code(409).send({ error: "Ce domaine est déjà celui d'une autre banque." });
    }
    if (await logoInconnu(parse.data.logoUrl)) {
      return reply.code(400).send({ error: "Ce logo n'est pas une image envoyée ici." });
    }
    if (await logoInconnu(parse.data.faviconUrl)) {
      return reply.code(400).send({ error: "Ce favicon n'est pas une image envoyée ici." });
    }
    const banque = await prisma.bank.create({ data: { ...parse.data, domain: domaine ?? null } });
    if (domaine) await inscrireDomaine(domaine);
    oublierBanques();
    await logAdminAction(request.auth!.sub, "BANK_CREATE", "Bank", banque.id, {
      slug: banque.slug,
      name: banque.name,
    });
    return reply.code(201).send({ bank: avecAdresses(banque) });
  });

  app.patch("/api/admin/system/banks/:id", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const parse = corpsBanquePatch.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.flatten() });
    }
    const banque = await prisma.bank.findUnique({ where: { id } });
    if (!banque) return reply.code(404).send({ error: "Banque introuvable." });

    /* Si on change le slug, vérifier qu'il n'est pas déjà pris par une AUTRE. */
    if (parse.data.slug && parse.data.slug !== banque.slug) {
      const collision = await prisma.bank.findUnique({ where: { slug: parse.data.slug } });
      if (collision) {
        return reply.code(409).send({ error: "Slug déjà utilisé." });
      }
    }

    if (parse.data.slug === "www") {
      return reply
        .code(400)
        .send({ error: "« www » est réservé : choisissez un autre identifiant." });
    }
    const { domaine, erreur } = lireDomaine(parse.data.domain);
    if (erreur) return reply.code(400).send({ error: erreur });
    if (domaine && domaine !== banque.domain) {
      const prise = await prisma.bank.findUnique({ where: { domain: domaine } });
      if (prise)
        return reply.code(409).send({ error: "Ce domaine est déjà celui d'une autre banque." });
    }

    if (await logoInconnu(parse.data.logoUrl)) {
      return reply.code(400).send({ error: "Ce logo n'est pas une image envoyée ici." });
    }
    if (await logoInconnu(parse.data.faviconUrl)) {
      return reply.code(400).send({ error: "Ce favicon n'est pas une image envoyée ici." });
    }

    const miseAJour = await prisma.bank.update({
      where: { id },
      data: { ...parse.data, domain: domaine },
    });
    if (domaine) await inscrireDomaine(domaine);
    oublierBanques();
    await logAdminAction(request.auth!.sub, "BANK_UPDATE", "Bank", id, parse.data);
    return { bank: avecAdresses(miseAJour) };
  });

  app.post("/api/admin/system/banks/:id/verify", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const banque = await prisma.bank.findUnique({ where: { id }, select: SELECTION_BANQUE });
    if (!banque) return reply.code(404).send({ error: "Banque introuvable." });
    const url = urlDeBanque(banque);
    if (!url) return { etat: "sans-adresse" };
    return { etat: await etatAdresse(url, banque.slug), url };
  });

  /* ─────────────────────── DOMAINES ─────────────────────── */

  app.get("/api/admin/system/domains", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const [domaines, banques] = await Promise.all([
      prisma.domain.findMany({ orderBy: { host: "asc" } }),
      prisma.bank.findMany({
        where: { domain: { not: null } },
        select: { id: true, name: true, slug: true, domain: true },
      }),
    ]);
    const principale = adressePrincipale();
    return {
      domains: domaines.map((d) => {
        const banque = banques.find((b) => b.domain === d.host);
        return {
          id: d.id,
          host: d.host,
          bank: banque ? { id: banque.id, name: banque.name } : null,
          url: banque ? urlDeBanque(banque) : null,
        };
      }),
      domainePrincipal: principale?.hote ?? null,
      // L'IP à mettre chez le registraire : celle où arrive déjà le domaine principal.
      ...(await reglageSousDomaines()),
    };
  });

  app.post("/api/admin/system/domains", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const parse = z.object({ host: z.string().min(1).max(253) }).safeParse(request.body);
    if (!parse.success) return reply.code(400).send({ error: "Indiquez un nom de domaine." });
    const { domaine, erreur } = lireDomaine(parse.data.host);
    if (erreur || !domaine) {
      return reply.code(400).send({ error: erreur ?? "Indiquez un nom de domaine." });
    }
    if (await prisma.domain.findUnique({ where: { host: domaine } })) {
      return reply.code(409).send({ error: "Ce domaine est déjà dans la liste." });
    }
    const cree = await prisma.domain.create({ data: { host: domaine } });
    await logAdminAction(request.auth!.sub, "DOMAIN_CREATE", "Domain", cree.id, { host: domaine });
    return reply.code(201).send({ domain: cree });
  });

  app.post("/api/admin/system/domains/:id/verify", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const domaine = await prisma.domain.findUnique({ where: { id } });
    if (!domaine) return reply.code(404).send({ error: "Domaine introuvable." });
    const banque = await prisma.bank.findUnique({
      where: { domain: domaine.host },
      select: SELECTION_BANQUE,
    });
    const url = banque ? urlDeBanque(banque) : null;
    if (banque && url) return { etat: await etatAdresse(url, banque.slug) };
    // Sans banque, rien ne répond encore : seul le réglage DNS se vérifie.
    const principale = adressePrincipale();
    const [ici, la] = await Promise.all([
      principale ? adressesIp(principale.hote) : Promise.resolve([]),
      adressesIp(domaine.host),
    ]);
    if (!la.length) return { etat: "dns" };
    if (ici.length && !la.some((ip) => ici.includes(ip))) return { etat: "ailleurs" };
    return { etat: "a-attribuer" };
  });

  app.delete("/api/admin/system/domains/:id", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const domaine = await prisma.domain.findUnique({ where: { id } });
    if (!domaine) return reply.code(404).send({ error: "Domaine introuvable." });
    // La banque qui l'utilisait revient sur son sous-domaine.
    await prisma.$transaction([
      prisma.bank.updateMany({ where: { domain: domaine.host }, data: { domain: null } }),
      prisma.domain.delete({ where: { id } }),
    ]);
    oublierBanques();
    await logAdminAction(request.auth!.sub, "DOMAIN_DELETE", "Domain", id, { host: domaine.host });
    return { ok: true };
  });

  app.delete("/api/admin/system/banks/:id", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const banque = await prisma.bank.findUnique({
      where: { id },
      include: { _count: { select: { admins: true, users: true } } },
    });
    if (!banque) return reply.code(404).send({ error: "Banque introuvable." });
    /* Supprimer une banque qui a des clients les ferait passer, sans le dire,
       à la banque principale. */
    if (banque._count.users > 0) {
      return reply.code(409).send({
        error: `${banque._count.users} client(s) encore rattaché(s). Déplacez-les d'abord.`,
      });
    }
    /* Interdit tant que des admins y sont rattachés. Les désaffilier
       d'abord via PATCH /admins/:id avec bankId: null, puis retenter. */
    if (banque._count.admins > 0) {
      return reply.code(409).send({
        error: `${banque._count.admins} admin(s) encore affilié(s). Les désaffilier d'abord.`,
      });
    }
    await prisma.bank.delete({ where: { id } });
    oublierBanques();
    await logAdminAction(request.auth!.sub, "BANK_DELETE", "Bank", id, {
      slug: banque.slug,
      name: banque.name,
    });
    return { ok: true };
  });

  /* ─────────────────────── ADMINS ─────────────────────── */

  app.get("/api/admin/system/admins", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const admins = await prisma.adminUser.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
        suspendedAt: true,
        totpEnabledAt: true,
        bankId: true,
        bank: { select: { id: true, slug: true, name: true } },
      },
    });
    return { admins };
  });

  app.post("/api/admin/system/admins", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const parse = corpsAdminCreation.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.flatten() });
    }
    const { email, name, role, bankId } = parse.data;

    const existe = await prisma.adminUser.findUnique({ where: { email } });
    if (existe) {
      return reply.code(409).send({ error: "Un admin avec cet e-mail existe déjà." });
    }

    /* La banque doit exister si précisée. On ne crée pas l'admin sans
       avoir validé la banque, sinon on laisserait une référence orpheline
       jusqu'au PATCH. */
    if (bankId) {
      const banque = await prisma.bank.findUnique({ where: { id: bankId } });
      if (!banque) return reply.code(400).send({ error: "Banque introuvable." });
    }

    const motDePasse = motDePasseTemporaire();
    const passwordHash = await bcrypt.hash(motDePasse, 12);
    const cree = await prisma.adminUser.create({
      data: { email: email.toLowerCase(), name, role, bankId: bankId ?? null, passwordHash },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        bankId: true,
        createdAt: true,
      },
    });

    await logAdminAction(request.auth!.sub, "ADMIN_CREATE", "AdminUser", cree.id, {
      email: cree.email,
      role: cree.role,
      bankId: cree.bankId,
    });

    /* motDePasseTemporaire renvoyé UNE SEULE FOIS. Le SUPERADMIN le
       transmet au nouvel admin par un canal sécurisé (Signal, en main
       propre). Pas de reconsultation possible — il devra le réinitialiser
       via POST /:id/password/reset si perdu. */
    return reply.code(201).send({ admin: cree, temporaryPassword: motDePasse });
  });

  app.patch("/api/admin/system/admins/:id", async (request, reply) => {
    const moi = request.auth!.sub;
    if (!(await garantirSuperAdmin(moi, reply))) return;
    const { id } = request.params as { id: string };
    const parse = corpsAdminPatch.safeParse(request.body);
    if (!parse.success) {
      return reply.code(400).send({ error: parse.error.flatten() });
    }

    const cible = await prisma.adminUser.findUnique({ where: { id } });
    if (!cible) return reply.code(404).send({ error: "Admin introuvable." });

    /* Garde-fou 1 : on ne SE rétrograde pas et on ne SE suspend pas. */
    if (id === moi) {
      if (parse.data.role && parse.data.role !== cible.role) {
        return reply.code(400).send({ error: "Vous ne pouvez pas changer votre propre rôle." });
      }
      if (parse.data.suspended === true) {
        return reply.code(400).send({ error: "Vous ne pouvez pas vous suspendre vous-même." });
      }
    }

    /* Garde-fou 2 : rétrograder le DERNIER SUPERADMIN actif briserait
       toutes les routes réservées. Pareil pour le suspendre. */
    if (cible.role === "SUPERADMIN" && cible.suspendedAt === null) {
      const vaRetirerSuperadmin = parse.data.role === "ADMIN" || parse.data.suspended === true;
      if (vaRetirerSuperadmin) {
        const actifs = await nombreDeSuperadminsActifs();
        if (actifs <= 1) {
          return reply.code(400).send({
            error: "Impossible : il doit rester au moins un SUPERADMIN actif.",
          });
        }
      }
    }

    /* Si bankId pointe vers une banque inexistante, refuser. */
    if (parse.data.bankId) {
      const banque = await prisma.bank.findUnique({ where: { id: parse.data.bankId } });
      if (!banque) return reply.code(400).send({ error: "Banque introuvable." });
    }

    const dataPrisma: {
      name?: string;
      role?: "ADMIN" | "SUPERADMIN";
      bankId?: string | null;
      suspendedAt?: Date | null;
    } = {};
    if (parse.data.name !== undefined) dataPrisma.name = parse.data.name;
    if (parse.data.role !== undefined) dataPrisma.role = parse.data.role;
    if (parse.data.bankId !== undefined) dataPrisma.bankId = parse.data.bankId;
    if (parse.data.suspended !== undefined) {
      dataPrisma.suspendedAt = parse.data.suspended ? new Date() : null;
    }

    const miseAJour = await prisma.adminUser.update({
      where: { id },
      data: dataPrisma,
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        bankId: true,
        suspendedAt: true,
      },
    });

    await logAdminAction(moi, "ADMIN_UPDATE", "AdminUser", id, dataPrisma);
    return { admin: miseAJour };
  });

  app.post("/api/admin/system/admins/:id/password/reset", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const cible = await prisma.adminUser.findUnique({ where: { id } });
    if (!cible) return reply.code(404).send({ error: "Admin introuvable." });

    const motDePasse = motDePasseTemporaire();
    const passwordHash = await bcrypt.hash(motDePasse, 12);

    /* tokenVersion++ INVALIDE toutes les sessions en cours de l'admin ciblé :
       si quelqu'un avait son cookie, il est déconnecté instantanément. C'est
       exactement ce qu'on veut sur un reset de mot de passe forcé. */
    await prisma.adminUser.update({
      where: { id },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    });

    await logAdminAction(request.auth!.sub, "ADMIN_PASSWORD_RESET", "AdminUser", id, {
      byForce: true,
    });

    return { temporaryPassword: motDePasse };
  });

  app.delete("/api/admin/system/admins/:id", async (request, reply) => {
    const moi = request.auth!.sub;
    if (!(await garantirSuperAdmin(moi, reply))) return;
    const { id } = request.params as { id: string };

    /* Garde-fou : on ne supprime JAMAIS son propre compte — on se
       verrouillerait hors du système. */
    if (id === moi) {
      return reply.code(400).send({ error: "Vous ne pouvez pas supprimer votre propre compte." });
    }

    const cible = await prisma.adminUser.findUnique({ where: { id } });
    if (!cible) return reply.code(404).send({ error: "Admin introuvable." });

    /* Garde-fou : ne pas supprimer le dernier SUPERADMIN actif. */
    if (cible.role === "SUPERADMIN" && cible.suspendedAt === null) {
      const actifs = await nombreDeSuperadminsActifs();
      if (actifs <= 1) {
        return reply.code(400).send({
          error: "Impossible : il doit rester au moins un SUPERADMIN actif.",
        });
      }
    }

    /* Prisma refuse la suppression si des FK pointent dessus (decidedUsers,
       decidedTransfers, …). Pour un admin qui a déjà travaillé, préférer
       la SUSPENSION (PATCH avec suspended=true) à la suppression. On rend
       un message explicite. */
    try {
      await prisma.adminUser.delete({ where: { id } });
    } catch {
      return reply.code(409).send({
        error:
          "Cet admin a des décisions historiques liées. Suspendez-le plutôt " +
          "(PATCH avec suspended: true).",
      });
    }

    await logAdminAction(moi, "ADMIN_DELETE", "AdminUser", id, {
      email: cible.email,
      role: cible.role,
    });
    return { ok: true };
  });

  /* ─────────────────────── CLIENTS → BANQUE ───────────────────────
     Rattacher/détacher un CLIENT à une banque. Réservé au SUPERADMIN
     pour une raison simple : un ADMIN affilié à la banque X ne doit
     pas pouvoir déplacer un client vers la banque Y (ni l'inverse).
     L'auto-affiliation à l'approbation couvre le cas général des
     nouveaux clients ; cette route gère les corrections manuelles et
     les clients historiques (bankId null). */
  const corpsAffilierClient = z.object({
    bankId: z.string().uuid().nullable(),
  });

  app.patch("/api/admin/system/users/:id/bank", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const { id } = request.params as { id: string };
    const parsed = corpsAffilierClient.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { bankId } = parsed.data;

    const client = await prisma.user.findUnique({
      where: { id },
      select: { id: true, bankId: true },
    });
    if (!client) return reply.code(404).send({ error: "Client introuvable." });

    /* Si une banque est fournie, elle doit exister (FK posée plus tard
       mais autant filtrer tôt pour un meilleur message). */
    if (bankId) {
      const banque = await prisma.bank.findUnique({ where: { id: bankId } });
      if (!banque) return reply.code(400).send({ error: "Cette banque n'existe pas." });
    }

    await prisma.user.update({ where: { id }, data: { bankId } });
    await logAdminAction(request.auth!.sub, "CLIENT_BANK_SET", "User", id, {
      from: client.bankId,
      to: bankId,
    });
    return { ok: true, bankId };
  });

  /* ─────────────── DÉMÉNAGEMENT DES DONNÉES ─────────────── */

  const motDePasseFichier = z.string().min(8).max(200);

  /** « principale » désigne les clients rattachés à aucune banque. */
  async function banqueVisee(id: string) {
    if (id === "principale") return { bankId: null, slug: "principale", name: "Banque principale" };
    if (!z.string().uuid().safeParse(id).success) return null;
    const banque = await prisma.bank.findUnique({ where: { id } });
    return banque && { bankId: banque.id, slug: banque.slug, name: banque.name };
  }

  app.post("/api/admin/system/banks/:id/export", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const cible = await banqueVisee((request.params as { id: string }).id);
    if (!cible) return reply.code(404).send({ error: "Banque introuvable." });
    const corps = z.object({ motDePasse: motDePasseFichier }).safeParse(request.body);
    if (!corps.success) {
      return reply.code(400).send({ error: "Choisissez un mot de passe d'au moins 8 caractères." });
    }
    const { archive, resume } = await composerArchive(cible.bankId, cible.name);
    if (!resume.clients) {
      return reply.code(409).send({ error: "Cette banque n'a aucun client à exporter." });
    }
    await logAdminAction(request.auth!.sub, "BANK_EXPORT", "Bank", cible.bankId ?? "principale", {
      ...resume,
    });
    const jour = new Date().toISOString().slice(0, 10);
    return reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Disposition", `attachment; filename="openbanking-${cible.slug}-${jour}.obx"`)
      .header("Cache-Control", "no-store")
      .send(scellerArchive(archive, corps.data.motDePasse));
  });

  app.post("/api/admin/system/banks/:id/import", async (request, reply) => {
    if (!(await garantirSuperAdmin(request.auth!.sub, reply))) return;
    const cible = await banqueVisee((request.params as { id: string }).id);
    if (!cible) return reply.code(404).send({ error: "Banque introuvable." });
    try {
      const piece = await request.file({ limits: { fileSize: MAX_ARCHIVE_BYTES, files: 1 } });
      if (!piece) return reply.code(400).send({ error: "Choisissez le fichier à importer." });
      const contenu = await piece.toBuffer();
      // Le mot de passe est envoyé AVANT le fichier : multipart ne lit que ce qui précède.
      const champ = piece.fields.motDePasse as { value?: unknown } | undefined;
      const motDePasse = motDePasseFichier.safeParse(champ?.value);
      if (!motDePasse.success) {
        return reply.code(400).send({ error: "Saisissez le mot de passe choisi à l'export." });
      }
      const archive = ouvrirArchive(contenu, motDePasse.data);
      const resume = await importerArchive(cible.bankId, archive);
      await logAdminAction(request.auth!.sub, "BANK_IMPORT", "Bank", cible.bankId ?? "principale", {
        ...resume,
        origine: archive.origine,
      });
      return { ok: true, resume };
    } catch (erreur) {
      if (erreur instanceof ArchiveError || erreur instanceof PrivateFileError) {
        return reply.code(400).send({ error: erreur.message });
      }
      if ((erreur as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.code(413).send({ error: "Fichier trop volumineux (100 Mo au maximum)." });
      }
      throw erreur;
    }
  });
}
