import type { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";

/**
 * Append-only record of who changed what. Every module writes through this one function, so the
 * audit trail looks the same everywhere (and can later move to its own store without touching
 * the modules).
 */
export type AuditEntry = {
    action: string; // "staff.add", "clinic.update", "doctor.schedule.replace" …
    entityType: string; // "User", "Clinic", "Doctor", "FormField" …
    entityId: string;
    clinicId?: string | null;
    actorUserId?: string | null;
    actorPlatformUserId?: string | null;
    diff?: Prisma.InputJsonValue;
    ip?: string | null;
};

/** The person acting, as seen by services (no req/res). */
export type Actor = { userId: string; ip?: string };

export const recordAudit = (e: AuditEntry) =>
    prisma.auditLog.create({
        data: {
            action: e.action,
            entityType: e.entityType,
            entityId: e.entityId,
            clinicId: e.clinicId ?? null,
            actorUserId: e.actorUserId ?? null,
            actorPlatformUserId: e.actorPlatformUserId ?? null,
            diff: e.diff,
            ip: e.ip ?? null,
        },
    });
