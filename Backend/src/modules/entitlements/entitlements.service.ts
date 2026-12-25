import { prisma } from "../../config/db.js";
import { AppError, errors } from "../../utils/errors.js";
import {
    type Entitlements,
    type FeatureKey,
    LIMIT_LABELS,
    type LimitKey,
    computeEntitlements,
    withinLimit,
} from "./entitlements.rules.js";

/**
 * The single place every module asks "what does this organization get?" and "is it within its
 * limits?". Reads live from the database on each call, so a super-admin change applies to the
 * very next request (no deploy, no cache to clear).
 */

export const getEntitlements = async (
    organizationId: string,
    now = new Date(),
): Promise<Entitlements> => {
    const [sub, override, catalogue] = await Promise.all([
        prisma.subscription.findFirst({
            where: { organizationId },
            orderBy: { createdAt: "desc" },
            select: { plan: true },
        }),
        prisma.organizationOverride.findUnique({ where: { organizationId } }),
        prisma.feature.findMany({ where: { isActive: true }, select: { key: true } }),
    ]);
    return computeEntitlements({
        plan: sub?.plan ?? null,
        override,
        activeFeatureKeys: catalogue.map((f) => f.key),
        now,
    });
};

/** People and things the organization currently uses (what the limits are measured against). */
export const getUsage = async (organizationId: string) => {
    const [clinics, staff, doctors] = await Promise.all([
        prisma.clinic.count({ where: { organizationId, isActive: true } }),
        // A person counts once, however many clinics or roles they have: the owner / org admins
        // plus everyone with an active role at one of the organization's clinics.
        prisma.user.count({
            where: {
                isActive: true,
                OR: [
                    { orgMemberships: { some: { organizationId, isActive: true } } },
                    { memberships: { some: { isActive: true, clinic: { organizationId } } } },
                ],
            },
        }),
        prisma.doctor.count({ where: { isActive: true, clinic: { organizationId } } }),
    ]);
    return { maxClinics: clinics, maxStaff: staff, maxDoctors: doctors };
};

/** Is this person already counted as staff of the organization? (Then adding a role is free.) */
export const isCountedStaff = async (organizationId: string, userId: string) =>
    (await prisma.user.count({
        where: {
            id: userId,
            isActive: true,
            OR: [
                { orgMemberships: { some: { organizationId, isActive: true } } },
                { memberships: { some: { isActive: true, clinic: { organizationId } } } },
            ],
        },
    })) > 0;

/** Throw 403 PLAN_LIMIT_REACHED if adding `adding` more would go past the limit. */
export const assertWithinLimit = async (
    organizationId: string,
    key: LimitKey,
    used: number,
    adding = 1,
    entitlements?: Entitlements,
) => {
    const e = entitlements ?? (await getEntitlements(organizationId));
    const limit = e.limits[key];
    if (!withinLimit(limit, used, adding)) {
        throw errors.planLimit(
            `Your ${e.plan?.name ?? "current"} plan allows ${limit} ${LIMIT_LABELS[key]}. Upgrade to add more.`,
            { limit: key, max: limit, used },
        );
    }
};

export const hasFeature = async (organizationId: string, key: FeatureKey) =>
    (await getEntitlements(organizationId)).features.includes(key);

/** Throw 403 FEATURE_NOT_IN_PLAN unless the organization's plan (or override) includes the feature. */
export const assertFeature = async (organizationId: string, key: FeatureKey) => {
    if (await hasFeature(organizationId, key)) return;
    const feature = await prisma.feature.findUnique({ where: { key }, select: { name: true } });
    throw new AppError(
        403,
        "FEATURE_NOT_IN_PLAN",
        `${feature?.name ?? key} is not included in your plan. Upgrade to use it.`,
        { feature: key },
    );
};
