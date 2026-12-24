import { Router } from "express";
import { z } from "zod";
import type { Prisma, StaffRole } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import { requireClinicAccess, requireStaff, validate } from "../../middleware/index.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import {
    MAX_PASSWORD_LENGTH,
    generateTemporaryPassword,
    hashPassword,
    passwordProblems,
} from "../../utils/crypto.js";
import { AppError, errors } from "../../utils/errors.js";
import { asyncHandler, created, ok } from "../../utils/http.js";
import { isSingleAmount } from "../../utils/money.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { revokeAllSessions } from "../auth/sessions.js";

/**
 * Staff of one clinic, managed by the organization owner/admins or the clinic's ADMIN.
 *   GET   /api/clinics/:clinicId/staff                         list
 *   POST  /api/clinics/:clinicId/staff                         add a doctor / receptionist / admin
 *   PATCH /api/clinics/:clinicId/staff/:userId                 change roles, or remove access
 *   POST  /api/clinics/:clinicId/staff/:userId/reset-password  new temporary password
 *
 * New people get a TEMPORARY password (typed by the owner, or generated). They must choose their
 * own at first login: until then every staff route answers 403 PASSWORD_CHANGE_REQUIRED.
 * Someone who already has an account (a doctor working at two clinics) keeps their login; they
 * just get access to this clinic too.
 */
export const clinicStaffRouter = Router({ mergeParams: true });

clinicStaffRouter.use(requireStaff, requireClinicAccess({ roles: ["ADMIN"] }));

const access = (req: { clinicAccess?: ClinicAccess }) => req.clinicAccess!;
const isOrgAdmin = (a: ClinicAccess) => a.orgRole === "OWNER" || a.orgRole === "ADMIN";

const audit = (
    a: ClinicAccess,
    actorUserId: string,
    action: string,
    entityId: string,
    diff?: Prisma.InputJsonValue,
    ip?: string,
) =>
    prisma.auditLog.create({
        data: { clinicId: a.clinicId, actorUserId, action, entityType: "User", entityId, diff, ip },
    });

// ── Listing ──────────────────────────────────────────────────────────────────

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

    const byUser = new Map<
        string,
        {
            userId: string;
            name: string;
            email: string | null;
            phone: string | null;
            roles: StaffRole[];
            isActive: boolean;
            mustChangePassword: boolean;
            lastLoginAt: Date | null;
            doctor: (typeof doctors)[number] | null;
        }
    >();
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

clinicStaffRouter.get(
    "/",
    asyncHandler(async (req, res) => {
        const a = access(req);
        const [staff, orgAdmins] = await Promise.all([
            loadStaff(a.clinicId),
            prisma.organizationMember.findMany({
                where: { organizationId: a.organizationId, isActive: true },
                select: { role: true, user: { select: { id: true, name: true, email: true } } },
            }),
        ]);
        ok(res, {
            staff,
            /** Owners/admins of the whole organization: they can manage every clinic. */
            organizationAdmins: orgAdmins.map((m) => ({ ...m.user, orgRole: m.role })),
        });
    }),
);

// ── Adding ───────────────────────────────────────────────────────────────────

const Role = z.enum(["ADMIN", "DOCTOR", "RECEPTIONIST"]);

const DoctorDetails = z.object({
    displayName: z.string().trim().min(2).max(100).optional(),
    specialty: z.string().trim().min(2, "Enter the specialty").max(80),
    qualification: z.string().trim().max(120).optional(),
    registrationNumber: z.string().trim().max(60).optional(),
    feePaise: z
        .number()
        .int()
        .refine(isSingleAmount, "Fee must be between ₹0 and ₹10,00,000 (in paise)")
        .optional(),
});

const AddBody = z
    .object({
        name: z.string().trim().min(2, "Enter the name").max(100),
        email: z.string().trim().toLowerCase().email("Enter a valid email").max(254).optional(),
        phone: z.string().trim().max(25).optional(),
        role: Role,
        /** Leave out to have one generated (it's returned once in the response). */
        temporaryPassword: z.string().max(MAX_PASSWORD_LENGTH).optional(),
        doctor: DoctorDetails.optional(),
    })
    .refine((b) => b.email || b.phone, {
        message: "Give an email or a mobile number (they log in with it)",
        path: ["email"],
    })
    .refine((b) => b.role !== "DOCTOR" || b.doctor, {
        message: "Doctor details are required for the DOCTOR role",
        path: ["doctor"],
    });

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
            { maxDoctors: max },
        );
    }
};

/** Create or re-activate this person's doctor profile at the clinic. */
const upsertDoctorProfile = async (
    tx: Prisma.TransactionClient,
    clinicId: string,
    userId: string,
    name: string,
    d: z.infer<typeof DoctorDetails>,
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

clinicStaffRouter.post(
    "/",
    validate({ body: AddBody }),
    asyncHandler(async (req, res) => {
        const a = access(req);
        const body = req.body as z.infer<typeof AddBody>;

        if (body.role === "ADMIN" && !isOrgAdmin(a)) {
            throw errors.forbidden("Only the organization owner can add clinic admins.");
        }
        const phone = body.phone ? normalizeIndianMobile(body.phone) : null;
        if (body.phone && !phone) {
            throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
        }

        // Does this person already have an account?
        const [byEmail, byPhone] = await Promise.all([
            body.email ? prisma.user.findUnique({ where: { email: body.email } }) : null,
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
                        role: body.role,
                    },
                },
            });
            if (m?.isActive) {
                throw errors.conflict(
                    `${existing.name} already has the ${body.role.toLowerCase()} role here.`,
                );
            }
        }

        if (body.role === "DOCTOR") {
            const hasProfile = existing
                ? await prisma.doctor.findUnique({
                      where: { clinicId_userId: { clinicId: a.clinicId, userId: existing.id } },
                      select: { isActive: true },
                  })
                : null;
            if (!hasProfile?.isActive) await assertDoctorSlot(a.organizationId);
        }

        let temporaryPassword: string | null = null;
        if (!existing) {
            temporaryPassword = body.temporaryPassword ?? generateTemporaryPassword();
            const problems = passwordProblems(temporaryPassword);
            if (problems.length) {
                throw errors.validation({ temporaryPassword: `Needs ${problems.join(", ")}.` });
            }
        }
        const passwordHash = temporaryPassword ? await hashPassword(temporaryPassword) : null;

        const userId = await prisma.$transaction(async (tx) => {
            const user =
                existing ??
                (await tx.user.create({
                    data: {
                        name: body.name,
                        email: body.email,
                        phone,
                        passwordHash: passwordHash!,
                        mustChangePassword: true,
                    },
                }));
            await tx.membership.upsert({
                where: {
                    userId_clinicId_role: {
                        userId: user.id,
                        clinicId: a.clinicId,
                        role: body.role,
                    },
                },
                create: { userId: user.id, clinicId: a.clinicId, role: body.role },
                update: { isActive: true },
            });
            if (body.role === "DOCTOR" && body.doctor) {
                await upsertDoctorProfile(tx, a.clinicId, user.id, user.name, body.doctor);
            }
            return user.id;
        });

        await audit(
            a,
            req.auth!.id,
            "staff.add",
            userId,
            { role: body.role, existingAccount: !!existing },
            req.ip,
        );
        const [staff] = await loadStaff(a.clinicId, [userId]);
        res.setHeader("Cache-Control", "no-store");
        created(res, {
            staff,
            existingAccount: !!existing,
            /** Give this to the person: shown only now, never again. Null for existing accounts. */
            temporaryPassword,
            loginWith: body.email ?? phone,
        });
    }),
);

// ── Changing roles / removing access ─────────────────────────────────────────

const UserParams = z.object({ userId: z.string().trim().min(10).max(40) });

const UpdateBody = z
    .object({
        /** The complete set of roles this person should have here (replaces the current set). */
        roles: z.array(Role).min(1).max(3).optional(),
        /** false = remove all access to this clinic (their login keeps working elsewhere). */
        isActive: z.boolean().optional(),
        /** Needed when adding the DOCTOR role to someone who has no doctor profile here. */
        doctor: DoctorDetails.optional(),
    })
    .refine((b) => b.roles || b.isActive !== undefined, {
        message: "Nothing to change",
        path: ["roles"],
    });

/** Load the target and refuse changes the actor isn't allowed to make. */
const loadTarget = async (a: ClinicAccess, actorId: string, userId: string) => {
    if (userId === actorId) throw errors.forbidden("You can't change your own access.");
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

clinicStaffRouter.patch(
    "/:userId",
    validate({ params: UserParams, body: UpdateBody }),
    asyncHandler(async (req, res) => {
        const a = access(req);
        const { userId } = req.valid!.params as z.infer<typeof UserParams>;
        const body = req.body as z.infer<typeof UpdateBody>;
        const target = await loadTarget(a, req.auth!.id, userId);

        if (body.roles?.includes("ADMIN") && !isOrgAdmin(a)) {
            const alreadyAdmin = target.memberships.some((m) => m.role === "ADMIN" && m.isActive);
            if (!alreadyAdmin)
                throw errors.forbidden(
                    "Only the organization owner can make someone a clinic admin.",
                );
        }

        const profile = await prisma.doctor.findUnique({
            where: { clinicId_userId: { clinicId: a.clinicId, userId } },
        });
        const wantsDoctor = body.isActive !== false && (body.roles ?? []).includes("DOCTOR");
        if (wantsDoctor && !profile && !body.doctor) {
            throw errors.validation({
                doctor: "Doctor details are required to add the DOCTOR role",
            });
        }
        if (wantsDoctor && !profile?.isActive) await assertDoctorSlot(a.organizationId);

        await prisma.$transaction(async (tx) => {
            if (body.isActive === false) {
                await tx.membership.updateMany({
                    where: { userId, clinicId: a.clinicId },
                    data: { isActive: false },
                });
                await tx.doctor.updateMany({
                    where: { userId, clinicId: a.clinicId },
                    data: { isActive: false },
                });
                return;
            }
            const roles =
                body.roles ??
                // isActive: true without roles → bring back the roles they had
                target.memberships.map((m) => m.role);
            for (const role of ["ADMIN", "DOCTOR", "RECEPTIONIST"] as const) {
                const on = roles.includes(role);
                if (on) {
                    await tx.membership.upsert({
                        where: { userId_clinicId_role: { userId, clinicId: a.clinicId, role } },
                        create: { userId, clinicId: a.clinicId, role },
                        update: { isActive: true },
                    });
                } else {
                    await tx.membership.updateMany({
                        where: { userId, clinicId: a.clinicId, role },
                        data: { isActive: false },
                    });
                }
            }
            if (roles.includes("DOCTOR")) {
                if (body.doctor)
                    await upsertDoctorProfile(tx, a.clinicId, userId, target.name, body.doctor);
                else
                    await tx.doctor.updateMany({
                        where: { userId, clinicId: a.clinicId },
                        data: { isActive: true },
                    });
            } else {
                await tx.doctor.updateMany({
                    where: { userId, clinicId: a.clinicId },
                    data: { isActive: false },
                });
            }
        });

        await audit(
            a,
            req.auth!.id,
            "staff.update",
            userId,
            { roles: body.roles ?? null, isActive: body.isActive ?? null },
            req.ip,
        );
        const [staff] = await loadStaff(a.clinicId, [userId]);
        ok(res, { staff });
    }),
);

// ── Password reset ───────────────────────────────────────────────────────────

const ResetBody = z.object({ temporaryPassword: z.string().max(MAX_PASSWORD_LENGTH).optional() });

clinicStaffRouter.post(
    "/:userId/reset-password",
    validate({ params: UserParams, body: ResetBody }),
    asyncHandler(async (req, res) => {
        const a = access(req);
        const { userId } = req.valid!.params as z.infer<typeof UserParams>;
        const target = await loadTarget(a, req.auth!.id, userId);

        // One login can work for several organizations. Resetting it from here would let this
        // clinic take over the person's access elsewhere, so only allow it inside one organization.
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

        const temporaryPassword =
            (req.body as z.infer<typeof ResetBody>).temporaryPassword ??
            generateTemporaryPassword();
        const problems = passwordProblems(temporaryPassword);
        if (problems.length)
            throw errors.validation({ temporaryPassword: `Needs ${problems.join(", ")}.` });

        await prisma.user.update({
            where: { id: userId },
            data: { passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true },
        });
        const endedSessions = await revokeAllSessions("staff", userId);
        await audit(a, req.auth!.id, "staff.reset_password", userId, undefined, req.ip);

        res.setHeader("Cache-Control", "no-store");
        ok(res, { temporaryPassword, endedSessions, loginWith: target.email ?? target.phone });
    }),
);
