import type { OrganizationOverride, Prisma } from "../../../../generated/prisma/client.js";
import { prisma } from "../../../config/db.js";
import { errors } from "../../../utils/errors.js";
import { recordAudit } from "../../audit/audit.service.js";
import { isOverrideActive } from "../../entitlements/entitlements.rules.js";
import { getEntitlements, getUsage } from "../../entitlements/entitlements.service.js";
import type { PlatformActor } from "../catalog/catalog.service.js";
import type { PutOverrideInput } from "./overrides.validation.js";

/**
 * Per-customer deals, on top of the customer's plan (super admin only):
 *   "pays Starter but gets 10 staff and online payments until 31 March"
 * One override per organization; PUT replaces it, DELETE removes it. Expired overrides simply
 * stop applying (the entitlements engine checks expiresAt on every request).
 */

const toOverrideView = (o: OrganizationOverride | null, now = new Date()) =>
    o && {
        limits: o.limits,
        addFeatureKeys: o.addFeatureKeys,
        removeFeatureKeys: o.removeFeatureKeys,
        reason: o.reason,
        expiresAt: o.expiresAt,
        isActive: isOverrideActive(o, now),
        createdByPlatformUserId: o.createdByPlatformUserId,
        updatedAt: o.updatedAt,
    };

const loadOrganization = async (organizationId: string) => {
    const org = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, name: true, override: true },
    });
    if (!org) throw errors.notFound("Organization");
    return org;
};

const assertKnownFeatures = async (keys: string[]) => {
    if (!keys.length) return;
    const found = new Set(
        (
            await prisma.feature.findMany({ where: { key: { in: keys } }, select: { key: true } })
        ).map((f) => f.key),
    );
    const unknown = [...new Set(keys)].filter((k) => !found.has(k));
    if (unknown.length)
        throw errors.validation({ featureKeys: `Unknown feature: ${unknown.join(", ")}` });
};

/** What a customer gets right now, why, and how much of it they use (for support and sales). */
export const getOrganizationEntitlements = async (organizationId: string) => {
    const org = await loadOrganization(organizationId);
    const [entitlements, usage] = await Promise.all([
        getEntitlements(organizationId),
        getUsage(organizationId),
    ]);
    return {
        organization: { id: org.id, name: org.name },
        entitlements: { ...entitlements, usage },
        override: toOverrideView(org.override),
    };
};

export const putOverride = async (
    actor: PlatformActor,
    organizationId: string,
    input: PutOverrideInput,
) => {
    await loadOrganization(organizationId);
    const add = [...new Set(input.addFeatureKeys ?? [])];
    const remove = [...new Set(input.removeFeatureKeys ?? [])];
    await assertKnownFeatures([...add, ...remove]);
    const both = add.filter((k) => remove.includes(k));
    if (both.length)
        throw errors.validation({ addFeatureKeys: `Both added and removed: ${both.join(", ")}` });

    const data = {
        limits: (input.limits ?? {}) as Prisma.InputJsonValue,
        addFeatureKeys: add,
        removeFeatureKeys: remove,
        reason: input.reason,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        createdByPlatformUserId: actor.platformUserId,
    };
    await prisma.organizationOverride.upsert({
        where: { organizationId },
        create: { organizationId, ...data },
        update: data,
    });
    await recordAudit({
        actorPlatformUserId: actor.platformUserId,
        action: "organization.override.put",
        entityType: "Organization",
        entityId: organizationId,
        diff: input as Prisma.InputJsonValue,
        ip: actor.ip,
    });
    return getOrganizationEntitlements(organizationId);
};

export const deleteOverride = async (actor: PlatformActor, organizationId: string) => {
    await loadOrganization(organizationId);
    const { count } = await prisma.organizationOverride.deleteMany({ where: { organizationId } });
    if (count === 0) throw errors.notFound("Override");
    await recordAudit({
        actorPlatformUserId: actor.platformUserId,
        action: "organization.override.delete",
        entityType: "Organization",
        entityId: organizationId,
        ip: actor.ip,
    });
};
