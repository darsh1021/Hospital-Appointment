import { prisma } from "../config/db.js";
import type { AuthStore } from "./auth.js";

/**
 * Prisma-backed session lookups for the auth middleware. One indexed primary-key read per request.
 * (When traffic grows, put a short Redis cache in front of these; revocation must then clear it.)
 */
export const prismaAuthStore: AuthStore = {
    async findStaffSession(sessionId, userId, now) {
        const s = await prisma.authSession.findUnique({
            where: { id: sessionId },
            select: {
                userId: true,
                expiresAt: true,
                revokedAt: true,
                user: { select: { name: true, isActive: true, mustChangePassword: true } },
            },
        });
        if (!s || s.userId !== userId || s.revokedAt || s.expiresAt <= now || !s.user?.isActive)
            return null;
        return { name: s.user.name, mustChangePassword: s.user.mustChangePassword };
    },

    async findPatientSession(sessionId, accountId, now) {
        const s = await prisma.authSession.findUnique({
            where: { id: sessionId },
            select: {
                patientAccountId: true,
                expiresAt: true,
                revokedAt: true,
                patientAccount: { select: { phone: true } },
            },
        });
        if (
            !s ||
            s.patientAccountId !== accountId ||
            s.revokedAt ||
            s.expiresAt <= now ||
            !s.patientAccount
        )
            return null;
        return { phone: s.patientAccount.phone };
    },

    async findPlatformSession(sessionId, platformUserId, now) {
        const s = await prisma.platformSession.findUnique({
            where: { id: sessionId },
            select: {
                platformUserId: true,
                expiresAt: true,
                revokedAt: true,
                platformUser: { select: { name: true, role: true, isActive: true } },
            },
        });
        if (!s || s.platformUserId !== platformUserId || s.revokedAt || s.expiresAt <= now)
            return null;
        if (!s.platformUser.isActive) return null;
        return { name: s.platformUser.name, role: s.platformUser.role };
    },
};
