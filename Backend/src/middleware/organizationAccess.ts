import type { RequestHandler } from "express";
import type { OrgRole } from "../../generated/prisma/client.js";
import { prisma } from "../config/db.js";
import { AppError, errors } from "../utils/errors.js";
import { type SubscriptionState, canWrite, subscriptionState } from "./clinicAccess.js";

/**
 * Organization-level access for routes under /api/organizations/:organizationId/…
 * (things that belong to the whole business, like adding a clinic). Only OrganizationMembers
 * (OWNER / ADMIN) pass; clinic-only staff get 404, like requireClinicAccess.
 */
export type OrganizationAccess = {
    organizationId: string;
    organizationName: string;
    orgRole: OrgRole;
    subscription: SubscriptionState;
};

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ORG_ID = /^[a-z0-9]{20,40}$/i;

export const requireOrganizationAccess =
    (opts: { orgRoles?: OrgRole[] } = {}): RequestHandler =>
    (req, _res, next) => {
        (async () => {
            if (req.auth?.kind !== "staff") throw errors.unauthorized();
            const organizationId = req.params.organizationId;
            if (!organizationId || !ORG_ID.test(organizationId)) {
                throw errors.notFound("Organization");
            }

            const org = await prisma.organization.findUnique({
                where: { id: organizationId },
                select: {
                    id: true,
                    name: true,
                    isActive: true,
                    members: {
                        where: { userId: req.auth.id, isActive: true },
                        select: { role: true },
                        take: 1,
                    },
                    subscriptions: {
                        orderBy: { createdAt: "desc" },
                        take: 1,
                        select: { status: true, trialEndsAt: true },
                    },
                },
            });
            const member = org?.members[0];
            if (!org || !member) throw errors.notFound("Organization");
            if (!org.isActive) throw errors.forbidden("This organization is disabled.");
            if (opts.orgRoles && !opts.orgRoles.includes(member.role)) {
                throw errors.forbidden("Only the organization owner can do this.");
            }

            const subscription = subscriptionState(org.subscriptions[0] ?? null, new Date());
            if (!READ_METHODS.has(req.method) && !canWrite(subscription)) {
                throw new AppError(
                    402,
                    "SUBSCRIPTION_INACTIVE",
                    "This organization's subscription is not active. The owner can renew it from Billing.",
                    { subscription },
                );
            }
            req.organizationAccess = {
                organizationId: org.id,
                organizationName: org.name,
                orgRole: member.role,
                subscription,
            };
        })().then(() => next(), next);
    };
