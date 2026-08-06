import { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

export async function logAdminAction(
  adminId: string,
  action: string,
  entityType: string,
  entityId: string,
  meta?: Record<string, unknown>
) {
  await prisma.auditLog.create({
    data: {
      actorType: "ADMIN",
      actorId: adminId,
      action,
      entityType,
      entityId,
      meta: meta as Prisma.InputJsonValue | undefined,
    },
  });
}
