import { Router } from "express";
import { z } from "zod";
import type { OrgRole, StaffRole } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import {
    loginAccountRateLimit,
    loginRateLimit,
    requireStaffAllowPasswordChange,
    signupRateLimit,
    validate,
} from "../../middleware/index.js";
import {
    MAX_PASSWORD_LENGTH,
    hashPassword,
    needsRehash,
    passwordProblems,
    verifyPassword,
} from "../../utils/crypto.js";
import { AppError, errors } from "../../utils/errors.js";
import { asyncHandler, created, noContent, ok } from "../../utils/http.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { uniqueSlug } from "../../utils/slug.js";
import {
    clearRefreshCookie,
    clientMeta,
    issueSession,
    readRefreshCookie,
    revokeAllSessions,
    revokeByRefreshToken,
    rotateSession,
    sessionResponse,
} from "./sessions.js";

/**
 * Staff login: clinic owners, doctors and receptionists (the User table).
 *   POST /api/auth/staff/login        { identifier: email or mobile, password }
 *   POST /api/auth/staff/refresh      (refresh cookie)            → new access token
 *   POST /api/auth/staff/logout       (refresh cookie)            → ends this session
 *   POST /api/auth/staff/logout-all   (Bearer)                    → ends every other session
 *   GET  /api/auth/staff/me           (Bearer)                    → profile + clinics they can switch to
 *   POST /api/auth/staff/password     (Bearer) { currentPassword, newPassword }  (also clears a temporary password)
 *   POST /api/auth/staff/signup       { name, email, password, organizationName, clinic } → new owner + trial
 */
export const staffAuthRouter = Router();

const WRONG_LOGIN = () =>
    new AppError(401, "INVALID_CREDENTIALS", "Wrong email/mobile or password.");

/**
 * Checking a password costs ~60 ms. When the account doesn't exist we still check against a
 * dummy hash, so the response time doesn't reveal which emails are registered.
 */
let dummyHash: Promise<string> | null = null;
const burnPasswordCheck = async (password: string) => {
    dummyHash ??= hashPassword("not-a-real-password-placeholder");
    await verifyPassword(password, await dummyHash);
};

const findUserByIdentifier = (identifier: string) => {
    const id = identifier.trim();
    if (id.includes("@")) return prisma.user.findUnique({ where: { email: id.toLowerCase() } });
    const phone = normalizeIndianMobile(id);
    return phone ? prisma.user.findUnique({ where: { phone } }) : Promise.resolve(null);
};

// ── Workspaces: the clinics this user may switch between ─────────────────────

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
 * Same rules as requireClinicAccess: organization OWNER/ADMIN see every active clinic of the
 * organization (as clinic ADMIN); everyone else sees the clinics they have a membership at.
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

export const publicUser = (u: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    mustChangePassword: boolean;
}) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone,
    /** true = show the "choose your own password" screen; other staff routes answer 403 until then */
    mustChangePassword: u.mustChangePassword,
});

// ── Routes ───────────────────────────────────────────────────────────────────

const LoginBody = z.object({
    identifier: z.string().trim().min(1, "Enter your email or mobile number").max(254),
    password: z.string().min(1, "Enter your password").max(MAX_PASSWORD_LENGTH),
});

staffAuthRouter.post(
    "/login",
    loginRateLimit(),
    loginAccountRateLimit(),
    validate({ body: LoginBody }),
    asyncHandler(async (req, res) => {
        const { identifier, password } = req.body as z.infer<typeof LoginBody>;
        const user = await findUserByIdentifier(identifier);
        if (!user) {
            await burnPasswordCheck(password);
            throw WRONG_LOGIN();
        }
        // Same answer for a wrong password and a deactivated account: don't confirm the password.
        if (!(await verifyPassword(password, user.passwordHash)) || !user.isActive)
            throw WRONG_LOGIN();

        const updates: { lastLoginAt: Date; passwordHash?: string } = { lastLoginAt: new Date() };
        if (needsRehash(user.passwordHash)) updates.passwordHash = await hashPassword(password); // e.g. old bcrypt → argon2id
        await prisma.user.update({ where: { id: user.id }, data: updates });

        const session = await issueSession("staff", user.id, clientMeta(req));
        ok(res, {
            ...sessionResponse(res, "staff", session),
            user: publicUser(user),
            ...(await loadWorkspaces(user.id)),
        });
    }),
);

staffAuthRouter.post(
    "/refresh",
    asyncHandler(async (req, res) => {
        try {
            const session = await rotateSession(
                "staff",
                readRefreshCookie(req, "staff"),
                clientMeta(req),
            );
            ok(res, sessionResponse(res, "staff", session));
        } catch (e) {
            clearRefreshCookie(res, "staff");
            throw e;
        }
    }),
);

staffAuthRouter.post(
    "/logout",
    asyncHandler(async (req, res) => {
        await revokeByRefreshToken("staff", readRefreshCookie(req, "staff"));
        clearRefreshCookie(res, "staff");
        noContent(res);
    }),
);

staffAuthRouter.post(
    "/logout-all",
    requireStaffAllowPasswordChange,
    asyncHandler(async (req, res) => {
        const ended = await revokeAllSessions("staff", req.auth!.id, {
            exceptSessionId: req.auth!.sessionId,
        });
        ok(res, { endedSessions: ended });
    }),
);

staffAuthRouter.get(
    "/me",
    requireStaffAllowPasswordChange,
    asyncHandler(async (req, res) => {
        const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth!.id } });
        ok(res, { user: publicUser(user), ...(await loadWorkspaces(user.id)) });
    }),
);

const PasswordBody = z.object({
    currentPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH),
    newPassword: z.string().max(MAX_PASSWORD_LENGTH),
});

staffAuthRouter.post(
    "/password",
    requireStaffAllowPasswordChange,
    validate({ body: PasswordBody }),
    asyncHandler(async (req, res) => {
        const { currentPassword, newPassword } = req.body as z.infer<typeof PasswordBody>;
        const user = await prisma.user.findUniqueOrThrow({ where: { id: req.auth!.id } });
        if (!(await verifyPassword(currentPassword, user.passwordHash))) {
            throw errors.validation({ currentPassword: "Current password is wrong." });
        }
        const problems = passwordProblems(newPassword);
        if (problems.length)
            throw errors.validation({ newPassword: `Needs ${problems.join(", ")}.` });
        if (newPassword === currentPassword) {
            throw errors.validation({
                newPassword: "Choose a password different from the current one.",
            });
        }

        await prisma.user.update({
            where: { id: user.id },
            data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false },
        });
        // A changed password should kick out anyone else who knew the old one.
        const ended = await revokeAllSessions("staff", user.id, {
            exceptSessionId: req.auth!.sessionId,
        });
        ok(res, { changed: true, endedSessions: ended });
    }),
);

// ── Owner sign-up: a new customer buys the product ───────────────────────────

/** Free trial length for new organizations. */
export const TRIAL_DAYS = 14;

const SignupBody = z.object({
    name: z.string().trim().min(2, "Enter your name").max(100),
    email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
    phone: z.string().trim().max(25).optional(),
    password: z.string().max(MAX_PASSWORD_LENGTH),
    organizationName: z.string().trim().min(2, "Enter your practice or business name").max(120),
    clinic: z.object({
        name: z.string().trim().min(2, "Enter the clinic name").max(120),
        category: z.string().trim().max(60).optional(),
        city: z.string().trim().max(80).optional(),
        state: z.string().trim().max(80).optional(),
    }),
    /** Plan code ("clinic-1", "clinic-2"…). Default: the first public plan. */
    planCode: z.string().trim().max(40).optional(),
});

/**
 * POST /api/auth/staff/signup
 * Creates, in one transaction: the owner's User, their Organization (owner = OWNER), the first
 * Clinic, and a 14-day TRIALING subscription on the chosen plan. Then logs them in.
 * Doctors and receptionists are added afterwards with POST /api/clinics/:clinicId/staff.
 */
staffAuthRouter.post(
    "/signup",
    signupRateLimit(),
    validate({ body: SignupBody }),
    asyncHandler(async (req, res) => {
        const body = req.body as z.infer<typeof SignupBody>;

        const phone = body.phone ? normalizeIndianMobile(body.phone) : null;
        if (body.phone && !phone) {
            throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
        }
        const problems = passwordProblems(body.password);
        if (problems.length) throw errors.validation({ password: `Needs ${problems.join(", ")}.` });

        const plan = await prisma.plan.findFirst({
            where: body.planCode
                ? { code: body.planCode, isActive: true }
                : { isPublic: true, isActive: true },
            orderBy: { sortOrder: "asc" },
            include: { prices: { where: { interval: "MONTHLY", isActive: true }, take: 1 } },
        });
        if (!plan) throw errors.validation({ planCode: "Unknown plan." });
        const price = plan.prices[0];
        if (!price) throw errors.internal("This plan has no active price.");

        const taken = await prisma.user.findFirst({
            where: { OR: [{ email: body.email }, ...(phone ? [{ phone }] : [])] },
            select: { email: true },
        });
        if (taken) {
            throw errors.conflict(
                "An account with this email or mobile already exists. Please log in.",
                {
                    field: taken.email === body.email ? "email" : "phone",
                },
            );
        }

        const passwordHash = await hashPassword(body.password);
        const now = new Date();
        const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 86_400_000);

        const { user, clinic } = await prisma.$transaction(async (tx) => {
            const user = await tx.user.create({
                data: { name: body.name, email: body.email, phone, passwordHash, lastLoginAt: now },
            });
            const org = await tx.organization.create({
                data: {
                    name: body.organizationName,
                    billingEmail: body.email,
                    billingPhone: phone,
                },
            });
            await tx.organizationMember.create({
                data: { userId: user.id, organizationId: org.id, role: "OWNER" },
            });
            const slug = await uniqueSlug(
                body.clinic.name,
                async (s) => (await tx.clinic.count({ where: { slug: s } })) > 0,
            );
            const clinic = await tx.clinic.create({
                data: {
                    organizationId: org.id,
                    name: body.clinic.name,
                    slug,
                    category: body.clinic.category,
                    city: body.clinic.city,
                    state: body.clinic.state,
                },
            });
            await tx.subscription.create({
                data: {
                    organizationId: org.id,
                    planId: plan.id,
                    planPriceId: price.id,
                    pricePaise: price.amountPaise,
                    status: "TRIALING",
                    trialEndsAt,
                    currentPeriodStart: now,
                    currentPeriodEnd: trialEndsAt,
                },
            });
            return { user, clinic };
        });

        const session = await issueSession("staff", user.id, clientMeta(req), now);
        created(res, {
            ...sessionResponse(res, "staff", session),
            user: publicUser(user),
            ...(await loadWorkspaces(user.id)),
            clinic: { id: clinic.id, name: clinic.name, slug: clinic.slug },
            subscription: {
                plan: plan.code,
                status: "TRIALING",
                trialEndsAt: trialEndsAt.toISOString(),
            },
        });
    }),
);
