import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashPassword, signToken, verifyPassword } from "../lib/auth.js";

/**
 * Adresse email CANONIQUE : espaces retirés, casse normalisée, AVANT toute
 * validation ou recherche en base.
 *
 * Sans cela, « Marie.Dupont@example.com » et « marie.dupont@example.com » sont
 * deux lignes distinctes pour la contrainte @unique de Postgres (sensible à la
 * casse) alors que ce sont la MÊME boîte mail chez tous les fournisseurs réels :
 * un client pouvait donc s'inscrire — ou basculer son adresse — sur celle d'un
 * autre titulaire, et recevoir son courrier. La base porte désormais un index
 * unique sur lower(email) : cette normalisation est ce qui l'accompagne côté code.
 */
const emailCanonique = z.string().trim().toLowerCase().email();

const registerSchema = z.object({
  email: emailCanonique,
  password: z.string().min(8),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  phone: z.string().optional(),
});

const loginSchema = z.object({
  email: emailCanonique,
  password: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance) {
  app.post("/api/auth/client/register", async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { email, password, firstName, lastName, phone } = parsed.data;

    // Recherche insensible à la casse : l'email entrant est déjà canonique, mais on
    // se protège aussi d'une éventuelle ligne héritée qui ne le serait pas encore.
    const existing = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing) return reply.code(409).send({ error: "Cet email est déjà utilisé" });

    let user;
    try {
      user = await prisma.user.create({
        data: {
          email,
          passwordHash: await hashPassword(password),
          firstName,
          lastName,
          phone,
        },
      });
    } catch (err) {
      // Course entre la vérification et l'écriture : l'index unique sur lower(email) tranche.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return reply.code(409).send({ error: "Cet email est déjà utilisé" });
      }
      throw err;
    }

    return reply.code(201).send({
      message: "Inscription reçue. Votre compte sera activé après validation par un administrateur.",
      userId: user.id,
      status: user.status,
    });
  });

  app.post("/api/auth/client/login", async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { email, password } = parsed.data;

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return reply.code(401).send({ error: "Email ou mot de passe incorrect" });
    }
    if (user.status !== "ACTIVE") {
      const messages: Record<string, string> = {
        PENDING: "Votre compte est en attente de validation par un administrateur.",
        REJECTED: "Votre demande d'ouverture de compte a été refusée.",
        SUSPENDED: "Votre compte a été suspendu. Contactez le support.",
      };
      return reply.code(403).send({ error: messages[user.status] ?? "Compte inactif" });
    }

    const token = signToken({ sub: user.id, role: "CLIENT", tv: user.tokenVersion });
    return reply.send({
      token,
      user: { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName },
    });
  });

  app.post("/api/auth/admin/login", async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { email, password } = parsed.data;

    // AdminUser n'est pas canonisé en base (l'email vient de SEED_ADMIN_EMAIL, tel
    // qu'écrit par l'exploitant) : la recherche, elle, doit rester insensible à la
    // casse, sinon un email seedé avec une majuscule ne se connecterait plus une
    // fois l'entrée normalisée par le schéma.
    const admin = await prisma.adminUser.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
    });
    if (!admin || !(await verifyPassword(password, admin.passwordHash))) {
      return reply.code(401).send({ error: "Email ou mot de passe incorrect" });
    }

    const token = signToken({ sub: admin.id, role: "ADMIN", adminRole: admin.role });
    return reply.send({
      token,
      admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role },
    });
  });
}
