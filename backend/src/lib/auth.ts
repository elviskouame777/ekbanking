import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { FastifyReply, FastifyRequest } from "fastify";
import { env } from "./env.js";
import { prisma } from "./prisma.js";

export type AuthRole = "CLIENT" | "ADMIN";

export interface AuthPayload {
  sub: string;
  role: AuthRole;
  adminRole?: "SUPERADMIN" | "ADMIN";
  /**
   * Génération de session vue à l'émission (User.tokenVersion). Un changement de
   * mot de passe incrémente le compteur en base : tous les jetons émis avant
   * portent alors une valeur périmée et sont refusés par requireClient.
   * Facultatif dans le type pour rester compatible avec les jetons d'avant la
   * migration — ceux-là valent 0, comme le défaut de la colonne.
   */
  tv?: number;
}

declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthPayload;
  }
}

const TOKEN_TTL = "12h";

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 12);
}

export function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: TOKEN_TTL });
}

function extractPayload(request: FastifyRequest): AuthPayload | null {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length);
  try {
    return jwt.verify(token, env.jwtSecret) as AuthPayload;
  } catch {
    return null;
  }
}

/**
 * Vérifie à CHAQUE requête que le porteur du jeton est toujours en règle.
 *
 * Un JWT est valide 12 h : sans cette relecture, suspendre un client ne l'arrêtait
 * pas — son jeton d'avant la suspension continuait de consulter les soldes, de créer
 * des virements et de révéler son numéro de carte pendant tout le reste du TTL.
 * C'est une lecture sur clé primaire, indexée : le coût est négligeable.
 */
export async function requireClient(request: FastifyRequest, reply: FastifyReply) {
  const payload = extractPayload(request);
  if (!payload || payload.role !== "CLIENT") {
    return reply.code(401).send({ error: "Authentification client requise" });
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: { status: true, tokenVersion: true },
  });
  if (!user || user.status !== "ACTIVE") {
    return reply.code(401).send({ error: "Session expirée ou compte inactif" });
  }

  // Le mot de passe a changé depuis l'émission de ce jeton : on le refuse.
  // C'est ce qui fait qu'un client qui se croit compromis chasse réellement
  // l'intrus au lieu de lui laisser jusqu'à 12 h d'accès aux soldes, aux PDF,
  // aux virements et au numéro de carte en clair.
  if ((payload.tv ?? 0) !== user.tokenVersion) {
    return reply.code(401).send({ error: "Session expirée, veuillez vous reconnecter" });
  }

  request.auth = payload;
}

export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  const payload = extractPayload(request);
  if (!payload || payload.role !== "ADMIN") {
    return reply.code(401).send({ error: "Authentification admin requise" });
  }

  // Un administrateur supprimé ne doit pas continuer d'agir avec un jeton encore valide.
  const admin = await prisma.adminUser.findUnique({
    where: { id: payload.sub },
    select: { id: true },
  });
  if (!admin) {
    return reply.code(401).send({ error: "Session expirée ou compte administrateur inconnu" });
  }

  request.auth = payload;
}
