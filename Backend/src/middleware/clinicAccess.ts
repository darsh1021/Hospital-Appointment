import type { RequestHandler } from "express";
import type { OrgRole, StaffRole, SubscriptionStatus } from "../../generated/prisma/client.js";
import { AppError, errors } from "../utils/errors.js";

/**
 * Multi-clinic access. Every clinic route looks like /api/clinics/:clinicId/…
 * A staff user may act in a clinic when EITHER
 *   - they are an active OrganizationMember (OWNER / ADMIN) of the clinic's organization: all its clinics, or
 *   - they have an active Membership (ADMIN / DOCTOR / RECEPTIONIST) at that one clinic.
 * Switching clinics in the UI just means calling a different :clinicId; this check runs every time,
 * so a receptionist of the skin clinic can never read the dental clinic's queue.
 */

/** Facts loaded for (clinic, user) in one go. Null = the clinic doesn't exist. */
export type ClinicAccessFacts = {
    clinic: {
        id: string;
        organizationId: string;
        name: string;
        timezone: string;
        isActive: boolean;
        organizationActive: boolean;
    };
    orgRole: OrgRole | null;
    staffRoles: StaffRole[];
    doctorId: string | null;
    subscription: { status: SubscriptionStatus; trialEndsAt: Date | null } | null;
};

export type ClinicAccessStore = {
    loadFacts(clinicId: string, userId: string): Promise<ClinicAccessFacts | null>;
};

/** What handlers get on req.clinicAccess. */
export type ClinicAccess = {
    clinicId: string;
    organizationId: string;
    clinicName: string;
    timezone: string;
    /** OWNER / ADMIN of the whole organization, or null. */
    orgRole: OrgRole | null;
    /** Effective clinic roles. Organization OWNER/ADMIN count as clinic ADMIN. */
    roles: StaffRole[];
    /** The caller's Doctor profile at this clinic, if they are a doctor here. */
    doctorId: string | null;
    subscription: SubscriptionState;
};

export type SubscriptionState =
    "OK" | "GRACE" | "TRIAL_EXPIRED" | "SUSPENDED" | "CANCELLED" | "NONE";

/**
 * Can this organization use the app right now?
 *   OK     ACTIVE, or TRIALING within the trial
 *   GRACE  PAST_DUE: renewal failed, still fully usable while we retry the payment
 *   other  read-only: they can see their data and pay, but not book tokens or change settings
 */
export const subscriptionState = (
    sub: ClinicAccessFacts["subscription"],
    now: Date,
): SubscriptionState => {
    if (!sub) return "NONE";
    switch (sub.status) {
        case "ACTIVE":
            return "OK";
        case "TRIALING":
            return !sub.trialEndsAt || sub.trialEndsAt > now ? "OK" : "TRIAL_EXPIRED";
        case "PAST_DUE":
            return "GRACE";
        case "SUSPENDED":
            return "SUSPENDED";
        case "CANCELLED":
            return "CANCELLED";
    }
};

export const canWrite = (s: SubscriptionState) => s === "OK" || s === "GRACE";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type ClinicAccessOptions = {
    /** Clinic roles allowed (any one is enough). Omit = any role at the clinic. */
    roles?: StaffRole[];
    /** Restrict to organization-level roles, e.g. ["OWNER"] for billing. */
    orgRoles?: OrgRole[];
    /** Billing / subscription routes must work while suspended, so the owner can pay. */
    allowInactiveSubscription?: boolean;
};

/**
 * Pure decision: given the facts, return the access object or throw the right error.
 *   404  clinic missing OR the user has no link to it (don't reveal that other clinics exist)
 *   403  linked, but the clinic is disabled or the role isn't allowed
 *   402  subscription not active and this is a write (POST/PUT/PATCH/DELETE)
 */
export const decideClinicAccess = (
    facts: ClinicAccessFacts | null,
    opts: ClinicAccessOptions,
    method: string,
    now: Date,
): ClinicAccess => {
    if (!facts || (!facts.orgRole && facts.staffRoles.length === 0))
        throw errors.notFound("Clinic");

    const { clinic, orgRole } = facts;
    if ((!clinic.isActive || !clinic.organizationActive) && !orgRole) {
        throw errors.forbidden("This clinic is currently disabled.");
    }

    const roles = [
        ...new Set<StaffRole>([...facts.staffRoles, ...(orgRole ? (["ADMIN"] as const) : [])]),
    ];

    if (opts.orgRoles && !(orgRole && opts.orgRoles.includes(orgRole))) {
        throw errors.forbidden("Only the organization owner can do this.");
    }
    if (opts.roles && !opts.roles.some((r) => roles.includes(r))) {
        throw errors.forbidden(
            `This needs the ${opts.roles.join(" or ").toLowerCase()} role at this clinic.`,
        );
    }

    const subscription = subscriptionState(facts.subscription, now);
    if (
        !READ_METHODS.has(method.toUpperCase()) &&
        !opts.allowInactiveSubscription &&
        !canWrite(subscription)
    ) {
        throw new AppError(
            402,
            "SUBSCRIPTION_INACTIVE",
            "This clinic's subscription is not active. The owner can renew it from Billing.",
            { subscription },
        );
    }

    return {
        clinicId: clinic.id,
        organizationId: clinic.organizationId,
        clinicName: clinic.name,
        timezone: clinic.timezone,
        orgRole,
        roles,
        doctorId: facts.doctorId,
        subscription,
    };
};

/** clinic ids are cuids; reject garbage before it reaches the database. */
const CLINIC_ID = /^[a-z0-9]{20,40}$/i;

export const createClinicAccess = (
    store: ClinicAccessStore,
    clock: () => Date = () => new Date(),
) => {
    /**
     * Use after requireStaff on routes with :clinicId.
     *   router.post("/clinics/:clinicId/tokens", requireStaff, requireClinicAccess({ roles: ["RECEPTIONIST", "ADMIN"] }), …)
     */
    const requireClinicAccess =
        (opts: ClinicAccessOptions = {}): RequestHandler =>
        (req, _res, next) => {
            (async () => {
                if (req.auth?.kind !== "staff") throw errors.unauthorized();
                const clinicId = req.params.clinicId;
                if (!clinicId || !CLINIC_ID.test(clinicId)) throw errors.notFound("Clinic");
                const facts = await store.loadFacts(clinicId, req.auth.id);
                req.clinicAccess = decideClinicAccess(facts, opts, req.method, clock());
            })().then(() => next(), next);
        };

    return { requireClinicAccess };
};

/**
 * Role gate for one route, used AFTER requireClinicAccess() on the router: no extra database
 * query, it reads req.clinicAccess. Organization owners/admins count as clinic ADMIN.
 *   router.use(requireStaff, requireClinicAccess());          // any staff may read
 *   router.put("/x", requireClinicRole("ADMIN"), …);           // only admins may change
 */
export const requireClinicRole =
    (...roles: StaffRole[]): RequestHandler =>
    (req, _res, next) => {
        const a = req.clinicAccess;
        if (!a) return next(errors.unauthorized());
        if (roles.some((r) => a.roles.includes(r))) return next();
        next(
            errors.forbidden(
                `This needs the ${roles.join(" or ").toLowerCase()} role at this clinic.`,
            ),
        );
    };
