import type { Prisma, StaffRole } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import { generateTemporaryPassword, hashPassword } from "../../utils/crypto.js";
import { AppError, errors } from "../../utils/errors.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { assertStrongPassword } from "../auth/password.service.js";
import { revokeAllSessions } from "../auth/session.service.js";
import type {
    AddStaffInput,
    DoctorDetailsInput,
    ResetPasswordInput,
    UpdateStaffInput,
} from "./staff.validation.js";

/**
 * Staff of one clinic: business rules. Every function gets the caller's ClinicAccess (from
 * requireClinicAccess) and the acting user's id; no req/res here.
 *
 * New people get a TEMPORARY password and must choose their own at first login. Someone who
 * already has an account (a doctor working at two clinics) keeps their login and just gets
 * access to this clinic too.
 */

/** Who did what, to whom (actor, entity, ip) for the audit log. */
export type Actor = { userId: string; ip?: string };

const isOrgAdmin = (a: ClinicAccess) => a.orgRole === "OWNER" || a.orgRole === "ADMIN";

const audit = (
    a: ClinicAccess,
    actor: Actor,
    action: string,
    entityId: string,
    diff?: Prisma.InputJsonValue,
) =>
    prisma.auditLog.create({
        data: {
            clinicId: a.clinicId,
            actorUserId: actor.userId,
            action,
            entityType: "User",
            entityId,
            diff,
            ip: actor.ip,
        },
    });

// ── Reading ──────────────────────────────────────────────────────────────────

/** One entry per person: their active roles here, login status and doctor profile. */
const loadStaff = async (clinicId: string, userIds?: string[]) => {
    const where = { clinicId, ...(userIds ? { userId: { in: userIds } } : {}) };
    const [memberships, doctors] = await Promise.all([
        prisma.membership.findMany({
            where,
            orderBy: { createdAt: "asc" },
            select: {
                role: true,
                isActive: true,
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        phone: true,
                        isActive: true,
                        mustChangePassword: true,
                        lastLoginAt: true,
                    },
                },
            },
        }),
        prisma.doctor.findMany({
            where,
            select: {
                id: true,
                userId: true,
                displayName: true,
                specialty: true,
                feePaise: true,
                isActive: true,
            },
        }),
    ]);

    type Staff = {
        userId: string;
        name: string;
        email: string | null;
        phone: string | null;
        roles: StaffRole[];
        isActive: boolean;
        mustChangePassword: boolean;
        lastLoginAt: Date | null;
        doctor: (typeof doctors)[number] | null;
    };
    const byUser = new Map<string, Staff>();
    for (const m of memberships) {
        let s = byUser.get(m.user.id);
        if (!s) {
            s = {
                userId: m.user.id,
                name: m.user.name,
                email: m.user.email,
                phone: m.user.phone,
                roles: [],
                isActive: false,
                mustChangePassword: m.user.mustChangePassword,
                lastLoginAt: m.user.lastLoginAt,
                doctor: null,
            };
            byUser.set(m.user.id, s);
        }
        if (m.isActive) {
            s.roles.push(m.role);
            s.isActive = m.user.isActive;
        }
    }
    for (const d of doctors) {
        const s = byUser.get(d.userId);
        if (s) s.doctor = d;
    }
    return [...byUser.values()];
};

const loadOne = async (clinicId: string, userId: string) =>
    (await loadStaff(clinicId, [userId]))[0];

export const listStaff = async (a: ClinicAccess) => {
    const [staff, orgAdmins] = await Promise.all([
        loadStaff(a.clinicId),
        prisma.organizationMember.findMany({
            where: { organizationId: a.organizationId, isActive: true },
            select: { role: true, user: { select: { id: true, name: true, email: true } } },
        }),
    ]);
    return {
        staff,
        /** Owners/admins of the whole organization: they can manage every clinic. */
        organizationAdmins: orgAdmins.map((m) => ({ ...m.user, orgRole: m.role })),
    };
};

// ── Shared rules ─────────────────────────────────────────────────────────────

/** Enforce the plan's doctor limit (Plan.maxDoctors, across all clinics of the organization). */
const assertDoctorSlot = async (organizationId: string) => {
    const sub = await prisma.subscription.findFirst({
        where: { organizationId },
        orderBy: { createdAt: "desc" },
        select: { plan: { select: { maxDoctors: true, name: true } } },
    });
    const max = sub?.plan.maxDoctors;
    if (max == null) return;
    const count = await prisma.doctor.count({
        where: { isActive: true, clinic: { organizationId } },
    });
    if (count >= max) {
        throw errors.planLimit(
            `Your ${sub!.plan.name} plan allows ${max} doctors. Upgrade to add more.`,
            {
                maxDoctors: max,
            },
        );
    }
};

/** Create or re-activate this person's doctor profile at the clinic. */
const upsertDoctorProfile = (
    tx: Prisma.TransactionClient,
    clinicId: string,
    userId: string,
    name: string,
    d: DoctorDetailsInput,
) => {
    const data = {
        displayName: d.displayName ?? (name.startsWith("Dr") ? name : `Dr. ${name}`),
        specialty: d.specialty,
        qualification: d.qualification,
        registrationNumber: d.registrationNumber,
        ...(d.feePaise !== undefined ? { feePaise: d.feePaise } : {}),
        isActive: true,
    };
    return tx.doctor.upsert({
        where: { clinicId_userId: { clinicId, userId } },
        create: { clinicId, userId, ...data },
        update: data,
    });
};

/** Load the person being changed and refuse changes the actor isn't allowed to make. */
const loadTarget = async (a: ClinicAccess, actor: Actor, userId: string) => {
    if (userId === actor.userId) throw errors.forbidden("You can't change your own access.");
    const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
            memberships: { where: { clinicId: a.clinicId } },
            orgMemberships: { where: { organizationId: a.organizationId, isActive: true } },
        },
    });
    if (!user || user.memberships.length === 0) throw errors.notFound("Staff member");
    if (user.orgMemberships.length > 0 && a.orgRole !== "OWNER") {
        throw errors.forbidden(
            "Only the organization owner can change another organization admin.",
        );
    }
    return user;
};

// ── Adding ───────────────────────────────────────────────────────────────────

export const addStaff = async (a: ClinicAccess, actor: Actor, input: AddStaffInput) => {
    if (input.role === "ADMIN" && !isOrgAdmin(a)) {
        throw errors.forbidden("Only the organization owner can add clinic admins.");
    }
    const phone = input.phone ? normalizeIndianMobile(input.phone) : null;
    if (input.phone && !phone) {
        throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
    }

    // Does this person already have an account?
    const [byEmail, byPhone] = await Promise.all([
        input.email ? prisma.user.findUnique({ where: { email: input.email } }) : null,
        phone ? prisma.user.findUnique({ where: { phone } }) : null,
    ]);
    if (byEmail && byPhone && byEmail.id !== byPhone.id) {
        throw errors.conflict("This email and this mobile belong to two different accounts.");
    }
    const existing = byEmail ?? byPhone;
    if (existing && !existing.isActive) {
        throw errors.conflict("That account is disabled. Contact support to re-enable it.");
    }
    if (existing) {
        const m = await prisma.membership.findUnique({
            where: {
                userId_clinicId_role: {
                    userId: existing.id,
                    clinicId: a.clinicId,
                    role: input.role,
                },
            },
        });
        if (m?.isActive) {
            throw errors.conflict(
                `${existing.name} already has the ${input.role.toLowerCase()} role here.`,
            );
        }
    }

    if (input.role === "DOCTOR") {
        const profile = existing
            ? await prisma.doctor.findUnique({
                  where: { clinicId_userId: { clinicId: a.clinicId, userId: existing.id } },
                  select: { isActive: true },
              })
            : null;
        if (!profile?.isActive) await assertDoctorSlot(a.organizationId);
    }

    let temporaryPassword: string | null = null;
    if (!existing) {
        temporaryPassword = input.temporaryPassword ?? generateTemporaryPassword();
        assertStrongPassword(temporaryPassword, "temporaryPassword");
    }
    const passwordHash = temporaryPassword ? await hashPassword(temporaryPassword) : null;

    const userId = await prisma.$transaction(async (tx) => {
        const user =
            existing ??
            (await tx.user.create({
                data: {
                    name: input.name,
                    email: input.email,
                    phone,
                    passwordHash: passwordHash!,
                    mustChangePassword: true,
                },
            }));
        await tx.membership.upsert({
            where: {
                userId_clinicId_role: { userId: user.id, clinicId: a.clinicId, role: input.role },
            },
            create: { userId: user.id, clinicId: a.clinicId, role: input.role },
            update: { isActive: true },
        });
        if (input.role === "DOCTOR" && input.doctor) {
            await upsertDoctorProfile(tx, a.clinicId, user.id, user.name, input.doctor);
        }
        return user.id;
    });

    await audit(a, actor, "staff.add", userId, { role: input.role, existingAccount: !!existing });
    return {
        staff: await loadOne(a.clinicId, userId),
        existingAccount: !!existing,
        /** Give this to the person: shown only now, never again. Null for existing accounts. */
        temporaryPassword,
        loginWith: input.email ?? phone,
    };
};

// ── Changing roles / removing access ─────────────────────────────────────────

export const updateStaff = async (
    a: ClinicAccess,
    actor: Actor,
    userId: string,
    input: UpdateStaffInput,
) => {
    const target = await loadTarget(a, actor, userId);

    if (input.roles?.includes("ADMIN") && !isOrgAdmin(a)) {
        const alreadyAdmin = target.memberships.some((m) => m.role === "ADMIN" && m.isActive);
        if (!alreadyAdmin)
            throw errors.forbidden("Only the organization owner can make someone a clinic admin.");
    }

    const profile = await prisma.doctor.findUnique({
        where: { clinicId_userId: { clinicId: a.clinicId, userId } },
    });
    const wantsDoctor = input.isActive !== false && (input.roles ?? []).includes("DOCTOR");
    if (wantsDoctor && !profile && !input.doctor) {
        throw errors.validation({ doctor: "Doctor details are required to add the DOCTOR role" });
    }
    if (wantsDoctor && !profile?.isActive) await assertDoctorSlot(a.organizationId);

    const inClinic = { userId, clinicId: a.clinicId };
    await prisma.$transaction(async (tx) => {
        if (input.isActive === false) {
            await tx.membership.updateMany({ where: inClinic, data: { isActive: false } });
            await tx.doctor.updateMany({ where: inClinic, data: { isActive: false } });
            return;
        }
        // isActive: true without roles → bring back the roles they had
        const roles = input.roles ?? target.memberships.map((m) => m.role);
        for (const role of ["ADMIN", "DOCTOR", "RECEPTIONIST"] as const) {
            if (roles.includes(role)) {
                await tx.membership.upsert({
                    where: { userId_clinicId_role: { ...inClinic, role } },
                    create: { ...inClinic, role },
                    update: { isActive: true },
                });
            } else {
                await tx.membership.updateMany({
                    where: { ...inClinic, role },
                    data: { isActive: false },
                });
            }
        }
        if (roles.includes("DOCTOR")) {
            if (input.doctor)
                await upsertDoctorProfile(tx, a.clinicId, userId, target.name, input.doctor);
            else await tx.doctor.updateMany({ where: inClinic, data: { isActive: true } });
        } else {
            await tx.doctor.updateMany({ where: inClinic, data: { isActive: false } });
        }
    });

    await audit(a, actor, "staff.update", userId, {
        roles: input.roles ?? null,
        isActive: input.isActive ?? null,
    });
    return { staff: await loadOne(a.clinicId, userId) };
};

// ── Password reset ───────────────────────────────────────────────────────────

export const resetStaffPassword = async (
    a: ClinicAccess,
    actor: Actor,
    userId: string,
    input: ResetPasswordInput,
) => {
    const target = await loadTarget(a, actor, userId);

    // One login can work for several organizations. Resetting it from here would let this clinic
    // take over the person's access elsewhere, so only allow it inside one organization.
    const elsewhere = await prisma.user.findUnique({
        where: { id: userId },
        select: {
            _count: {
                select: {
                    memberships: {
                        where: {
                            isActive: true,
                            clinic: { organizationId: { not: a.organizationId } },
                        },
                    },
                    orgMemberships: {
                        where: { isActive: true, organizationId: { not: a.organizationId } },
                    },
                },
            },
        },
    });
    if ((elsewhere?._count.memberships ?? 0) + (elsewhere?._count.orgMemberships ?? 0) > 0) {
        throw new AppError(
            403,
            "FORBIDDEN",
            `${target.name} also works at another organization, so only they can change their password (Forgot password, coming soon).`,
        );
    }

    const temporaryPassword = input.temporaryPassword ?? generateTemporaryPassword();
    assertStrongPassword(temporaryPassword, "temporaryPassword");

    await prisma.user.update({
        where: { id: userId },
        data: { passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true },
    });
    const endedSessions = await revokeAllSessions("staff", userId);
    await audit(a, actor, "staff.reset_password", userId);

    return { temporaryPassword, endedSessions, loginWith: target.email ?? target.phone };
};
