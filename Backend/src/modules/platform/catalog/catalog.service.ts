import type { Feature, Plan, PlanPrice, Prisma } from "../../../../generated/prisma/client.js";
import { prisma } from "../../../config/db.js";
import { errors } from "../../../utils/errors.js";
import { formatINR } from "../../../utils/money.js";
import { recordAudit } from "../../audit/audit.service.js";
import { LIMIT_KEYS } from "../../entitlements/entitlements.rules.js";
import type {
    AddPriceInput,
    CreateFeatureInput,
    CreatePlanInput,
    LimitsInput,
    UpdateFeatureInput,
    UpdatePlanInput,
} from "./catalog.validation.js";

/**
 * The super admin's product catalogue: plans (limits, feature switches, pricing-page text),
 * their prices, and the feature list. Every change applies to customers on the very next
 * request, because the entitlements engine reads these live.
 *
 * Prices are never edited in place: a new price replaces the old one for NEW buyers, and
 * existing subscriptions keep the price they signed up at (Subscription.pricePaise).
 */

/** Our platform staff member making the change. */
export type PlatformActor = { platformUserId: string; ip?: string };

const audit = (
    actor: PlatformActor,
    action: string,
    entityType: string,
    entityId: string,
    diff?: Prisma.InputJsonValue,
) =>
    recordAudit({
        actorPlatformUserId: actor.platformUserId,
        action,
        entityType,
        entityId,
        diff,
        ip: actor.ip,
    });

/** Customers currently on a plan (anything not cancelled). */
const LIVE_STATUSES = ["TRIALING", "ACTIVE", "PAST_DUE", "SUSPENDED"] as const;

const toPriceView = (p: PlanPrice) => ({
    id: p.id,
    interval: p.interval,
    amountPaise: p.amountPaise,
    amount: formatINR(p.amountPaise),
    isActive: p.isActive,
    createdAt: p.createdAt,
});

const toPlanView = (p: Plan & { prices: PlanPrice[] }, customers?: number) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    description: p.description,
    highlights: p.highlights,
    featureKeys: p.featureKeys,
    limits: Object.fromEntries(LIMIT_KEYS.map((k) => [k, p[k]])),
    smsCreditsMonthly: p.smsCreditsMonthly,
    isPublic: p.isPublic,
    isActive: p.isActive,
    sortOrder: p.sortOrder,
    prices: p.prices.map(toPriceView),
    ...(customers === undefined ? {} : { customers }),
});

const toFeatureView = (f: Feature) => ({
    key: f.key,
    name: f.name,
    description: f.description,
    category: f.category,
    isActive: f.isActive,
    sortOrder: f.sortOrder,
});

const pricesOrder = {
    orderBy: [
        { isActive: "desc" as const },
        { interval: "asc" as const },
        { createdAt: "desc" as const },
    ],
};

/** Feature keys must exist in the catalogue (a typo would silently grant nothing). */
const assertKnownFeatures = async (keys: string[] | undefined, field = "featureKeys") => {
    if (!keys?.length) return;
    const found = await prisma.feature.findMany({
        where: { key: { in: keys } },
        select: { key: true },
    });
    const known = new Set(found.map((f) => f.key));
    const unknown = [...new Set(keys)].filter((k) => !known.has(k));
    if (unknown.length)
        throw errors.validation({ [field]: `Unknown feature: ${unknown.join(", ")}` });
};

const limitColumns = (limits: LimitsInput | undefined) => {
    const data: Partial<Record<(typeof LIMIT_KEYS)[number], number | null>> = {};
    for (const k of LIMIT_KEYS) if (limits?.[k] !== undefined) data[k] = limits[k];
    return data;
};

const loadPlan = async (planId: string) => {
    const plan = await prisma.plan.findUnique({
        where: { id: planId },
        include: { prices: pricesOrder },
    });
    if (!plan) throw errors.notFound("Plan");
    return plan;
};

const countCustomers = async (planIds: string[]) => {
    const rows = await prisma.subscription.groupBy({
        by: ["planId"],
        where: { planId: { in: planIds }, status: { in: [...LIVE_STATUSES] } },
        _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.planId, r._count._all]));
};

// ── Plans ────────────────────────────────────────────────────────────────────

export const listPlans = async () => {
    const plans = await prisma.plan.findMany({
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        include: { prices: pricesOrder },
    });
    const customers = await countCustomers(plans.map((p) => p.id));
    return { plans: plans.map((p) => toPlanView(p, customers.get(p.id) ?? 0)) };
};

export const getPlan = async (planId: string) => {
    const plan = await loadPlan(planId);
    const customers = await countCustomers([plan.id]);
    return { plan: toPlanView(plan, customers.get(plan.id) ?? 0) };
};

/** A plan shown to new buyers must have a monthly price they can buy. */
const assertSellable = (isPublic: boolean, prices: { interval: string; isActive: boolean }[]) => {
    if (isPublic && !prices.some((p) => p.interval === "MONTHLY" && p.isActive)) {
        throw errors.validation({
            isPublic: "A public plan needs an active MONTHLY price (add one first).",
        });
    }
};

export const createPlan = async (actor: PlatformActor, input: CreatePlanInput) => {
    await assertKnownFeatures(input.featureKeys);
    if (await prisma.plan.findUnique({ where: { code: input.code } })) {
        throw errors.conflict(`A plan with the code "${input.code}" already exists.`, {
            field: "code",
        });
    }
    const isPublic = input.isPublic ?? false;
    assertSellable(
        isPublic,
        (input.prices ?? []).map((p) => ({ ...p, isActive: true })),
    );

    const plan = await prisma.plan.create({
        data: {
            code: input.code,
            name: input.name,
            description: input.description,
            highlights: input.highlights ?? [],
            featureKeys: [...new Set(input.featureKeys ?? [])],
            ...limitColumns(input.limits),
            smsCreditsMonthly: input.smsCreditsMonthly ?? 0,
            isPublic,
            sortOrder: input.sortOrder ?? 0,
            prices: { create: input.prices ?? [] },
        },
        include: { prices: pricesOrder },
    });
    await audit(actor, "plan.create", "Plan", plan.id, input as Prisma.InputJsonValue);
    return { plan: toPlanView(plan, 0) };
};

/**
 * Change anything on a plan. Limits and features apply to its customers immediately (lowering a
 * limit never removes what they already have; it only stops new additions above the limit).
 */
export const updatePlan = async (actor: PlatformActor, planId: string, input: UpdatePlanInput) => {
    const current = await loadPlan(planId);
    await assertKnownFeatures(input.featureKeys);
    const isActive = input.isActive ?? current.isActive;
    const isPublic = isActive ? (input.isPublic ?? current.isPublic) : false; // retired plans are never public
    assertSellable(isPublic, current.prices);

    const data: Prisma.PlanUpdateInput = {
        ...limitColumns(input.limits),
        isActive,
        isPublic,
    };
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.highlights !== undefined) data.highlights = input.highlights;
    if (input.featureKeys !== undefined) data.featureKeys = [...new Set(input.featureKeys)];
    if (input.smsCreditsMonthly !== undefined) data.smsCreditsMonthly = input.smsCreditsMonthly;
    if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;

    await prisma.plan.update({ where: { id: planId }, data });
    await audit(actor, "plan.update", "Plan", planId, input as Prisma.InputJsonValue);
    return getPlan(planId);
};

/**
 * Change a plan's price for one interval. The old price stops being sold (isActive = false) and
 * the new one is used for new buyers. Existing customers keep paying what they signed up at.
 */
export const addPrice = async (actor: PlatformActor, planId: string, input: AddPriceInput) => {
    const plan = await loadPlan(planId);
    const previous = plan.prices.find((p) => p.interval === input.interval && p.isActive) ?? null;
    if (previous?.amountPaise === input.amountPaise) {
        throw errors.conflict(
            `The current ${input.interval.toLowerCase()} price is already ${formatINR(input.amountPaise)}.`,
        );
    }

    await prisma.$transaction([
        prisma.planPrice.updateMany({
            where: { planId, interval: input.interval, isActive: true },
            data: { isActive: false },
        }),
        prisma.planPrice.create({
            data: { planId, interval: input.interval, amountPaise: input.amountPaise },
        }),
    ]);
    await audit(actor, "plan.price.add", "Plan", planId, {
        interval: input.interval,
        from: previous?.amountPaise ?? null,
        to: input.amountPaise,
    });
    const customersOnOldPrice = previous
        ? await prisma.subscription.count({
              where: { planPriceId: previous.id, status: { in: [...LIVE_STATUSES] } },
          })
        : 0;
    return {
        ...(await getPlan(planId)),
        /** Existing customers keep their old price (grandfathered). */
        customersKeepingOldPrice: customersOnOldPrice,
    };
};

// ── Feature catalogue ────────────────────────────────────────────────────────

export const listFeatures = async () => {
    const [features, plans] = await Promise.all([
        prisma.feature.findMany({ orderBy: [{ sortOrder: "asc" }, { key: "asc" }] }),
        prisma.plan.findMany({ select: { code: true, featureKeys: true } }),
    ]);
    return {
        features: features.map((f) => ({
            ...toFeatureView(f),
            /** Which plans include it (handy when deciding what goes where). */
            plans: plans.filter((p) => p.featureKeys.includes(f.key)).map((p) => p.code),
        })),
    };
};

export const createFeature = async (actor: PlatformActor, input: CreateFeatureInput) => {
    if (await prisma.feature.findUnique({ where: { key: input.key } })) {
        throw errors.conflict(`The feature ${input.key} already exists.`, { field: "key" });
    }
    const feature = await prisma.feature.create({
        data: { ...input, sortOrder: input.sortOrder ?? 0 },
    });
    await audit(actor, "feature.create", "Feature", feature.key, input as Prisma.InputJsonValue);
    return { feature: toFeatureView(feature) };
};

export const updateFeature = async (
    actor: PlatformActor,
    key: string,
    input: UpdateFeatureInput,
) => {
    const current = await prisma.feature.findUnique({ where: { key } });
    if (!current) throw errors.notFound("Feature");
    const feature = await prisma.feature.update({ where: { key }, data: input });
    await audit(actor, "feature.update", "Feature", key, input as Prisma.InputJsonValue);
    return { feature: toFeatureView(feature) };
};
