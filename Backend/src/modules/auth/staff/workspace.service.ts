import type { OrgRole, StaffRole } from "../../../../generated/prisma/client.js";
import { prisma } from "../../../config/db.js";

/** A clinic this person can switch to in the app, with their roles there. */
export type Workspace = {
    clinicId: string;
    clinicName: string;
    slug: string;
    organizationId: string;
    organizationName: string;
    orgRole: OrgRole | null;
    roles: StaffRole[];
    doctorId: string | null;
};

/**
 * The clinics a staff member may switch between. Same rules as requireClinicAccess:
 * organization OWNER/ADMIN see every active clinic of the organization (as clinic ADMIN);
 * everyone else sees the clinics they have a membership at.
 */
export const loadWorkspaces = async (userId: string) => {
    const [orgMemberships, memberships, doctors] = await Promise.all([
        prisma.organizationMember.findMany({
            where: { userId, isActive: true, organization: { isActive: true } },
            select: {
                role: true,
                organization: {
                    select: {
                        id: true,
                        name: true,
                        clinics: {
                            where: { isActive: true },
                            select: { id: true, name: true, slug: true },
                        },
                    },
                },
            },
        }),
        prisma.membership.findMany({
            where: {
                userId,
                isActive: true,
                clinic: { isActive: true, organization: { isActive: true } },
            },
            select: {
                role: true,
                clinic: {
                    select: {
                        id: true,
                        name: true,
                        slug: true,
                        organization: { select: { id: true, name: true } },
                    },
                },
            },
        }),
        prisma.doctor.findMany({
            where: { userId, isActive: true },
            select: { id: true, clinicId: true },
        }),
    ]);

    const byClinic = new Map<string, Workspace>();
    const upsert = (
        c: { id: string; name: string; slug: string },
        org: { id: string; name: string },
    ) => {
        let w = byClinic.get(c.id);
        if (!w) {
            w = {
                clinicId: c.id,
                clinicName: c.name,
                slug: c.slug,
                organizationId: org.id,
                organizationName: org.name,
                orgRole: null,
                roles: [],
                doctorId: null,
            };
            byClinic.set(c.id, w);
        }
        return w;
    };
    const addRole = (w: Workspace, r: StaffRole) => {
        if (!w.roles.includes(r)) w.roles.push(r);
    };

    for (const om of orgMemberships) {
        for (const c of om.organization.clinics) {
            const w = upsert(c, om.organization);
            w.orgRole = om.role;
            addRole(w, "ADMIN");
        }
    }
    for (const m of memberships) addRole(upsert(m.clinic, m.clinic.organization), m.role);
    for (const d of doctors) {
        const w = byClinic.get(d.clinicId);
        if (w) w.doctorId = d.id;
    }

    return {
        organizations: orgMemberships.map((om) => ({
            id: om.organization.id,
            name: om.organization.name,
            role: om.role,
        })),
        clinics: [...byClinic.values()].sort(
            (a, b) =>
                a.organizationName.localeCompare(b.organizationName) ||
                a.clinicName.localeCompare(b.clinicName),
        ),
    };
};
