import { prisma } from "../../../config/db.js";
import { hashPassword, verifyPassword } from "../../../utils/crypto.js";
import { AppError, errors } from "../../../utils/errors.js";
import { normalizeIndianMobile } from "../../../utils/phone.js";
import { uniqueSlug } from "../../../utils/slug.js";
import { payoutColumns, toPayoutView } from "../../organizations/organizations.service.js";
import { assertStrongPassword, checkLoginPassword, upgradedHash } from "../password.service.js";
import { type ClientMeta, issueSession, revokeAllSessions } from "../session.service.js";
import type { ChangePasswordInput, LoginInput, SignupInput } from "./staff-auth.validation.js";
import { loadWorkspaces } from "./workspace.service.js";

/**
 * Staff login business rules: clinic owners, doctors and receptionists (the User table).
 * No req/res here: controllers call these and turn the results into HTTP responses.
 */

/** Free trial length for new organizations. */
export const TRIAL_DAYS = 14;

const wrongLogin = () =>
    new AppError(401, "INVALID_CREDENTIALS", "Wrong email/mobile or password.");

/** What the app may see about a staff user (never the password hash). */
export const toPublicUser = (u: {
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

const findUserByIdentifier = (identifier: string) => {
    const id = identifier.trim();
    if (id.includes("@")) return prisma.user.findUnique({ where: { email: id.toLowerCase() } });
    const phone = normalizeIndianMobile(id);
    return phone ? prisma.user.findUnique({ where: { phone } }) : Promise.resolve(null);
};

/** Email or mobile + password → a new session, the user, and the clinics they can switch to. */
export const login = async (input: LoginInput, meta: ClientMeta) => {
    const user = await findUserByIdentifier(input.identifier);
    if (!(await checkLoginPassword(input.password, user))) throw wrongLogin();

    const passwordHash = await upgradedHash(input.password, user!.passwordHash);
    await prisma.user.update({
        where: { id: user!.id },
        data: { lastLoginAt: new Date(), ...(passwordHash ? { passwordHash } : {}) },
    });

    const session = await issueSession("staff", user!.id, meta);
    return { session, user: toPublicUser(user!), ...(await loadWorkspaces(user!.id)) };
};

export const getMe = async (userId: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return { user: toPublicUser(user), ...(await loadWorkspaces(user.id)) };
};

/** Log out every other device; returns how many sessions were ended. */
export const logoutOtherSessions = (userId: string, currentSessionId: string) =>
    revokeAllSessions("staff", userId, { exceptSessionId: currentSessionId });

/**
 * Change your own password. Also clears a temporary password, and logs out every OTHER session
 * (anyone who knew the old password is kicked out).
 */
export const changePassword = async (
    userId: string,
    currentSessionId: string,
    input: ChangePasswordInput,
) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
        throw errors.validation({ currentPassword: "Current password is wrong." });
    }
    assertStrongPassword(input.newPassword, "newPassword");
    if (input.newPassword === input.currentPassword) {
        throw errors.validation({
            newPassword: "Choose a password different from the current one.",
        });
    }

    await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(input.newPassword), mustChangePassword: false },
    });
    const endedSessions = await revokeAllSessions("staff", user.id, {
        exceptSessionId: currentSessionId,
    });
    return { changed: true, endedSessions };
};

/**
 * A new customer signs up. In one transaction: the owner's User, their Organization (owner =
 * OWNER), the first Clinic, a 14-day TRIALING subscription on the chosen plan, and (if given)
 * the payout account where patients' online payments go. Then logs in.
 * Doctors and receptionists are added afterwards with POST /api/clinics/:clinicId/staff.
 */
export const signupOwner = async (input: SignupInput, meta: ClientMeta) => {
    const phone = input.phone ? normalizeIndianMobile(input.phone) : null;
    if (input.phone && !phone) {
        throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
    }
    assertStrongPassword(input.password);

    const plan = await prisma.plan.findFirst({
        where: input.planCode
            ? { code: input.planCode, isActive: true }
            : { isPublic: true, isActive: true },
        orderBy: { sortOrder: "asc" },
        include: { prices: { where: { interval: "MONTHLY", isActive: true }, take: 1 } },
    });
    if (!plan) throw errors.validation({ planCode: "Unknown plan." });
    const price = plan.prices[0];
    if (!price) throw errors.internal("This plan has no active price.");
    if (input.doctor && plan.maxDoctors === 0) {
        throw errors.validation({ doctor: `The ${plan.name} plan doesn't include doctors.` });
    }

    const taken = await prisma.user.findFirst({
        where: { OR: [{ email: input.email }, ...(phone ? [{ phone }] : [])] },
        select: { email: true },
    });
    if (taken) {
        throw errors.conflict(
            "An account with this email or mobile already exists. Please log in.",
            {
                field: taken.email === input.email ? "email" : "phone",
            },
        );
    }

    const passwordHash = await hashPassword(input.password);
    const now = new Date();
    const trialEndsAt = new Date(now.getTime() + TRIAL_DAYS * 86_400_000);

    const { user, clinic, org, payout, doctor } = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
            data: { name: input.name, email: input.email, phone, passwordHash, lastLoginAt: now },
        });
        const org = await tx.organization.create({
            data: { name: input.organizationName, billingEmail: input.email, billingPhone: phone },
        });
        await tx.organizationMember.create({
            data: { userId: user.id, organizationId: org.id, role: "OWNER" },
        });
        const slug = await uniqueSlug(
            input.clinic.name,
            async (s) => (await tx.clinic.count({ where: { slug: s } })) > 0,
        );
        const clinic = await tx.clinic.create({
            data: {
                organizationId: org.id,
                name: input.clinic.name,
                slug,
                category: input.clinic.category,
                city: input.clinic.city,
                state: input.clinic.state,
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
        const payout = input.payout
            ? await tx.payoutAccount.create({
                  data: { organizationId: org.id, ...payoutColumns(input.payout) },
              })
            : null;
        // "I am also the doctor": DOCTOR role + doctor profile at the first clinic
        const doctor = input.doctor
            ? await (async () => {
                  await tx.membership.create({
                      data: { userId: user.id, clinicId: clinic.id, role: "DOCTOR" },
                  });
                  const d = input.doctor!;
                  return tx.doctor.create({
                      data: {
                          clinicId: clinic.id,
                          userId: user.id,
                          displayName:
                              d.displayName ??
                              (input.name.startsWith("Dr") ? input.name : `Dr. ${input.name}`),
                          specialty: d.specialty,
                          qualification: d.qualification,
                          registrationNumber: d.registrationNumber,
                          ...(d.feePaise !== undefined ? { feePaise: d.feePaise } : {}),
                      },
                  });
              })()
            : null;
        return { user, clinic, org, payout, doctor };
    });

    const session = await issueSession("staff", user.id, meta, now);
    return {
        session,
        user: toPublicUser(user),
        ...(await loadWorkspaces(user.id)),
        organization: { id: org.id, name: org.name },
        clinic: { id: clinic.id, name: clinic.name, slug: clinic.slug },
        /** Set when the owner is also the doctor: next step is their weekly timings. */
        doctor: doctor && {
            id: doctor.id,
            displayName: doctor.displayName,
            specialty: doctor.specialty,
            feePaise: doctor.feePaise,
        },
        /** Masked. null = not given yet: add it with PUT /api/organizations/:id/payout-account. */
        payoutAccount: toPayoutView(payout),
        subscription: {
            plan: plan.code,
            status: "TRIALING",
            trialEndsAt: trialEndsAt.toISOString(),
        },
    };
};
