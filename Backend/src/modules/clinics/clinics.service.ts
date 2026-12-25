import type { Clinic, Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import type { OrganizationAccess } from "../../middleware/organizationAccess.js";
import { errors } from "../../utils/errors.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { isValidSlug, uniqueSlug } from "../../utils/slug.js";
import { hhmmToMinutes, minutesToHHMM } from "../../utils/time.js";
import { type Actor, recordAudit } from "../audit/audit.service.js";
import { bookingUrl } from "./poster.service.js";
import { mergePublicPage, publicPageView } from "./public-page.js";
import {
    assertWithinLimit,
    getEntitlements,
    getUsage,
} from "../entitlements/entitlements.service.js";
import type { CreateClinicInput, UpdateClinicInput } from "./clinics.validation.js";

/**
 * Clinic details and booking rules. A clinic belongs to an organization; the organization's
 * plan decides how many clinics it may have.
 */

/** API shape of a clinic: booking opening time as "HH:MM", public page path included. */
export const toClinicView = (c: Clinic) => ({
    id: c.id,
    organizationId: c.organizationId,
    name: c.name,
    slug: c.slug,
    publicPath: `/c/${c.slug}`,
    /** Full link patients open (also inside the QR poster). */
    bookingUrl: bookingUrl(c.slug),
    category: c.category,
    phone: c.phone,
    email: c.email,
    addressLine: c.addressLine,
    city: c.city,
    state: c.state,
    pinCode: c.pinCode,
    country: c.country,
    timezone: c.timezone,
    bookingOpensAt: minutesToHHMM(c.bookingOpensMinute),
    advanceBookingDays: c.advanceBookingDays,
    dashboardHistoryDays: c.dashboardHistoryDays,
    publicTrackingEnabled: c.publicTrackingEnabled,
    maxTokensPerPhonePerDay: c.maxTokensPerPhonePerDay,
    autoCloseAfterMinutes: c.autoCloseAfterMinutes,
    cancellationCutoffMinutes: c.cancellationCutoffMinutes,
    requirePatientGender: c.requirePatientGender,
    requirePatientAge: c.requirePatientAge,
    defaultMaxTokensPerSession: c.defaultMaxTokensPerSession,
    /** Text for the public page (tagline, about, colour, facilities, map, social links). */
    page: publicPageView(c.publicProfile),
    isActive: c.isActive,
});

/** Turn the API fields into database columns (phone normalised, HH:MM → minutes). */
const toColumns = (input: Partial<CreateClinicInput & UpdateClinicInput>) => {
    const data: Prisma.ClinicUncheckedUpdateInput = {};
    for (const key of [
        "name",
        "category",
        "email",
        "addressLine",
        "city",
        "state",
        "pinCode",
        "timezone",
    ] as const) {
        // name / timezone can never be null here (the schema only allows null on the optional fields)
        if (input[key] !== undefined) (data as Record<string, unknown>)[key] = input[key];
    }
    if (input.phone !== undefined) {
        if (input.phone === null || input.phone === "") data.phone = null;
        else {
            const phone = normalizeIndianMobile(input.phone);
            if (!phone)
                throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
            data.phone = phone;
        }
    }
    if (input.bookingOpensAt !== undefined)
        data.bookingOpensMinute = hhmmToMinutes(input.bookingOpensAt);
    if (input.advanceBookingDays !== undefined) data.advanceBookingDays = input.advanceBookingDays;
    if (input.dashboardHistoryDays !== undefined)
        data.dashboardHistoryDays = input.dashboardHistoryDays;
    if (input.publicTrackingEnabled !== undefined)
        data.publicTrackingEnabled = input.publicTrackingEnabled;
    if (input.maxTokensPerPhonePerDay !== undefined)
        data.maxTokensPerPhonePerDay = input.maxTokensPerPhonePerDay;
    if (input.autoCloseAfterMinutes !== undefined)
        data.autoCloseAfterMinutes = input.autoCloseAfterMinutes;
    if (input.cancellationCutoffMinutes !== undefined)
        data.cancellationCutoffMinutes = input.cancellationCutoffMinutes;
    if (input.requirePatientGender !== undefined)
        data.requirePatientGender = input.requirePatientGender;
    if (input.requirePatientAge !== undefined) data.requirePatientAge = input.requirePatientAge;
    if (input.defaultMaxTokensPerSession !== undefined) {
        data.defaultMaxTokensPerSession = input.defaultMaxTokensPerSession;
    }
    return data;
};

export const getClinic = async (a: ClinicAccess) => {
    const clinic = await prisma.clinic.findUniqueOrThrow({ where: { id: a.clinicId } });
    return {
        clinic: toClinicView(clinic),
        /** What the caller can do here (the app uses this to show / hide screens). */
        you: { orgRole: a.orgRole, roles: a.roles, doctorId: a.doctorId },
        subscription: a.subscription,
        /** Features and limits of the organization's plan: the app hides what isn't included. */
        plan: await getEntitlements(a.organizationId),
    };
};

/**
 * Advance booking: the owner picks how many days ahead (advanceBookingDays), up to what the
 * plan allows (maxAdvanceBookingDays, set by the super admin; 0 = same day only).
 */
const checkBookingRules = async (
    organizationId: string,
    advanceBookingDays: number | undefined,
) => {
    if (advanceBookingDays === undefined || advanceBookingDays === 0) return;
    const e = await getEntitlements(organizationId);
    const max = e.limits.maxAdvanceBookingDays;
    if (max !== null && advanceBookingDays > max) {
        throw errors.planLimit(
            max === 0
                ? `Your ${e.plan?.name ?? "current"} plan is same-day booking only. Upgrade to let patients book ahead.`
                : `Your ${e.plan?.name ?? "current"} plan allows booking up to ${max} day${max === 1 ? "" : "s"} ahead.`,
            { limit: "maxAdvanceBookingDays", max, requested: advanceBookingDays },
        );
    }
};

/**
 * Settings only the organization OWNER may change (not clinic admins): how much history the
 * dashboards show, whether the tracking link is public, the tokens-per-phone-per-day limit, and
 * when forgotten sessions are closed automatically, and the online cancellation cutoff.
 */
const OWNER_ONLY_SETTINGS = [
    "dashboardHistoryDays",
    "publicTrackingEnabled",
    "maxTokensPerPhonePerDay",
    "autoCloseAfterMinutes",
    "cancellationCutoffMinutes",
] as const;

export const updateClinic = async (a: ClinicAccess, actor: Actor, input: UpdateClinicInput) => {
    await checkBookingRules(a.organizationId, input.advanceBookingDays);
    const ownerSettings = OWNER_ONLY_SETTINGS.filter((k) => input[k] !== undefined);
    if (ownerSettings.length && a.orgRole !== "OWNER") {
        throw errors.forbidden(
            `Only the organization owner can change: ${ownerSettings.join(", ")}.`,
        );
    }
    const data = toColumns(input);
    if (input.slug !== undefined) {
        if (!isValidSlug(input.slug)) {
            throw errors.validation({
                slug: "Use 3–60 lowercase letters, digits and single dashes (not a reserved word).",
            });
        }
        const taken = await prisma.clinic.findFirst({
            where: { slug: input.slug, id: { not: a.clinicId } },
            select: { id: true },
        });
        if (taken)
            throw errors.conflict("That page address is already used by another clinic.", {
                field: "slug",
            });
        data.slug = input.slug;
    }

    if (input.page !== undefined) {
        const current = await prisma.clinic.findUniqueOrThrow({
            where: { id: a.clinicId },
            select: { publicProfile: true },
        });
        data.publicProfile = mergePublicPage(current.publicProfile, input.page);
    }
    const clinic = await prisma.clinic.update({ where: { id: a.clinicId }, data });
    await recordAudit({
        clinicId: a.clinicId,
        actorUserId: actor.userId,
        action: "clinic.update",
        entityType: "Clinic",
        entityId: a.clinicId,
        diff: input as Prisma.InputJsonValue,
        ip: actor.ip,
    });
    return { clinic: toClinicView(clinic) };
};

/** All clinics of the organization (including disabled ones), for the owner's overview. */
export const listOrganizationClinics = async (o: OrganizationAccess) => {
    const [clinics, entitlements] = await Promise.all([
        prisma.clinic.findMany({
            where: { organizationId: o.organizationId },
            orderBy: { createdAt: "asc" },
        }),
        getEntitlements(o.organizationId),
    ]);
    return {
        clinics: clinics.map(toClinicView),
        limits: {
            maxClinics: entitlements.limits.maxClinics,
            activeClinics: clinics.filter((c) => c.isActive).length,
        },
    };
};

/**
 * Owner / org admin adds another clinic. Enforces the clinic limit of the plan (or the
 * organization's override), via the entitlements engine.
 */
export const createClinic = async (
    o: OrganizationAccess,
    actor: Actor,
    input: CreateClinicInput,
) => {
    const usage = await getUsage(o.organizationId);
    await assertWithinLimit(o.organizationId, "maxClinics", usage.maxClinics);
    await checkBookingRules(o.organizationId, input.advanceBookingDays);

    const slug = await uniqueSlug(
        input.name,
        async (s) => (await prisma.clinic.count({ where: { slug: s } })) > 0,
    );
    const clinic = await prisma.clinic.create({
        data: {
            ...(toColumns(input) as Prisma.ClinicUncheckedCreateInput),
            name: input.name,
            slug,
            organizationId: o.organizationId,
        },
    });
    await recordAudit({
        clinicId: clinic.id,
        actorUserId: actor.userId,
        action: "clinic.create",
        entityType: "Clinic",
        entityId: clinic.id,
        ip: actor.ip,
    });
    return { clinic: toClinicView(clinic) };
};
