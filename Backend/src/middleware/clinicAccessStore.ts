import { prisma } from "../config/db.js";
import type { ClinicAccessStore } from "./clinicAccess.js";

/**
 * Loads everything requireClinicAccess needs in ONE query: the clinic, its organization's
 * latest subscription, and this user's org membership, clinic memberships and doctor profile.
 */
export const prismaClinicAccessStore: ClinicAccessStore = {
    async loadFacts(clinicId, userId) {
        const clinic = await prisma.clinic.findUnique({
            where: { id: clinicId },
            select: {
                id: true,
                organizationId: true,
                name: true,
                timezone: true,
                isActive: true,
                organization: {
                    select: {
                        isActive: true,
                        members: {
                            where: { userId, isActive: true },
                            select: { role: true },
                            take: 1,
                        },
                        subscriptions: {
                            orderBy: { createdAt: "desc" },
                            take: 1,
                            select: { status: true, trialEndsAt: true },
                        },
                    },
                },
                memberships: { where: { userId, isActive: true }, select: { role: true } },
                doctors: { where: { userId, isActive: true }, select: { id: true }, take: 1 },
            },
        });
        if (!clinic) return null;

        return {
            clinic: {
                id: clinic.id,
                organizationId: clinic.organizationId,
                name: clinic.name,
                timezone: clinic.timezone,
                isActive: clinic.isActive,
                organizationActive: clinic.organization.isActive,
            },
            orgRole: clinic.organization.members[0]?.role ?? null,
            staffRoles: clinic.memberships.map((m) => m.role),
            doctorId: clinic.doctors[0]?.id ?? null,
            subscription: clinic.organization.subscriptions[0] ?? null,
        };
    },
};
