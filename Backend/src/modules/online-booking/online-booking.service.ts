import { prisma } from "../../config/db.js";
import { canWrite, subscriptionState } from "../../middleware/clinicAccess.js";
import { errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import { shiftView } from "../../utils/shifts.js";
import {
    type LocalDate,
    bookableDates,
    bookingWindow,
    hhmmToMinutes,
    localDate,
    minutesToHHMM,
    toDbDate,
} from "../../utils/time.js";
import type { ClientMeta } from "../auth/session.service.js";
import {
    cancelToken,
    issueToken,
    listTokenViews,
    loadTokenView,
} from "../bookings/booking.engine.js";
import { effectiveAdvanceDays } from "../entitlements/entitlements.rules.js";
import { getEntitlements } from "../entitlements/entitlements.service.js";
import { activeFieldDefs } from "../form-fields/form-fields.service.js";
import { publicPageView } from "../clinics/public-page.js";
import { resolveForAccount } from "../patients/patients.service.js";
import { dayBoard } from "../sessions/sessions.service.js";
import type { MyTokensInput, OnlineBookingInput } from "./online-booking.validation.js";

/**
 * What patients see: the clinic's public page (/c/<slug>), which sessions they can book, and
 * their own tokens. Booking itself goes through the shared booking engine. Nothing here exposes
 * other patients' names or phone numbers.
 */

const loadPublicClinic = async (slug: string, now = new Date()) => {
    const clinic = await prisma.clinic.findUnique({
        where: { slug },
        include: {
            organization: {
                select: {
                    isActive: true,
                    subscriptions: {
                        orderBy: { createdAt: "desc" },
                        take: 1,
                        select: { status: true, trialEndsAt: true },
                    },
                },
            },
        },
    });
    if (!clinic || !clinic.isActive || !clinic.organization.isActive)
        throw errors.notFound("Clinic");
    const bookingAvailable = canWrite(
        subscriptionState(clinic.organization.subscriptions[0] ?? null, now),
    );
    const entitlements = await getEntitlements(clinic.organizationId, now);
    /** Owner's setting, capped by the plan (super admin). */
    const advanceDays = effectiveAdvanceDays(
        clinic.advanceBookingDays,
        entitlements.limits.maxAdvanceBookingDays,
    );
    return { clinic, bookingAvailable, entitlements, advanceDays };
};

/** The clinic's public page: details, doctors and their week, the booking form. */
export const getClinicPage = async (slug: string, now = new Date()) => {
    const { clinic, bookingAvailable, advanceDays } = await loadPublicClinic(slug, now);
    const [doctors, fields] = await Promise.all([
        prisma.doctor.findMany({
            where: { clinicId: clinic.id, isActive: true },
            orderBy: { displayName: "asc" },
            include: {
                schedules: {
                    where: { isActive: true },
                    orderBy: [{ weekday: "asc" }, { startMinute: "asc" }],
                },
            },
        }),
        activeFieldDefs(clinic.id),
    ]);
    return {
        clinic: {
            name: clinic.name,
            slug: clinic.slug,
            category: clinic.category,
            phone: clinic.phone,
            addressLine: clinic.addressLine,
            city: clinic.city,
            state: clinic.state,
            pinCode: clinic.pinCode,
            email: clinic.email,
            timezone: clinic.timezone,
            /** Owner-written text for the page: tagline, about, brand colour, facilities, map, social. */
            page: publicPageView(clinic.publicProfile),
        },
        booking: {
            available: bookingAvailable,
            opensAt: minutesToHHMM(clinic.bookingOpensMinute),
            advanceBookingDays: advanceDays,
            dates: bookableDates(now, clinic.timezone, advanceDays),
        },
        doctors: doctors.map((d) => ({
            id: d.id,
            displayName: d.displayName,
            specialty: d.specialty,
            qualification: d.qualification,
            bio: d.bio,
            photoUrl: d.photoUrl,
            fee: formatINR(d.feePaise),
            feePaise: d.feePaise,
            week: d.schedules.map((s) =>
                shiftView({
                    weekday: s.weekday,
                    startMinute: s.startMinute,
                    endMinute: s.endMinute,
                    label: s.label,
                }),
            ),
        })),
        /** Extra questions on the booking form, besides name. */
        form: fields,
    };
};

export type SessionAvailability = "OPEN" | "FULL" | "NOT_OPEN_YET" | "ENDED" | "UNAVAILABLE";

/**
 * Sessions patients can book on a date, with a status each: OPEN, FULL, NOT_OPEN_YET (with the
 * opening time), ENDED or UNAVAILABLE. Counts only, never other patients' details.
 */
export const getAvailability = async (
    slug: string,
    date: LocalDate | undefined,
    now = new Date(),
) => {
    const { clinic, bookingAvailable, entitlements, advanceDays } = await loadPublicClinic(
        slug,
        now,
    );
    const day = date ?? localDate(now, clinic.timezone);
    const window = bookingWindow({
        now,
        tz: clinic.timezone,
        sessionDate: day,
        bookingOpensMinute: clinic.bookingOpensMinute,
        advanceBookingDays: advanceDays,
    });
    const [board, clinicTokens] = await Promise.all([
        dayBoard(clinic, day, undefined, now),
        prisma.token.count({
            where: {
                clinicId: clinic.id,
                session: { date: toDbDate(day) },
                status: { not: "CANCELLED" },
            },
        }),
    ]);
    const dailyCap = entitlements.limits.maxTokensPerDayPerClinic;
    const clinicFull = dailyCap !== null && clinicTokens >= dailyCap;

    const statusOf = (
        s: (typeof board.doctors)[number]["sessions"][number],
    ): SessionAvailability => {
        if (!bookingAvailable) return "UNAVAILABLE";
        if (s.phase === "ENDED" || (!window.open && window.reason === "PAST_DATE")) return "ENDED";
        if (!window.open) return "NOT_OPEN_YET";
        if (clinicFull || s.remaining === 0) return "FULL";
        return "OPEN";
    };

    return {
        date: day,
        opensAt: window.open ? null : window.opensAt.toISOString(),
        doctors: board.doctors.map((d) => ({
            doctor: d.doctor,
            onLeave: !!d.dayOff,
            sessions: d.sessions.map((s) => ({
                start: s.start,
                end: s.end,
                label: s.label,
                fee: formatINR(s.feePaise),
                feePaise: s.feePaise,
                remaining: s.remaining,
                status: statusOf(s),
            })),
        })),
    };
};

/** A logged-in patient books a token for themselves or a family member. */
export const bookOnline = async (
    slug: string,
    accountId: string,
    input: OnlineBookingInput,
    _meta: ClientMeta,
) => {
    const { clinic } = await loadPublicClinic(slug);
    const token = await issueToken({
        clinicId: clinic.id,
        doctorId: input.doctorId,
        date: input.date,
        startMinute: hhmmToMinutes(input.start),
        source: "ONLINE",
        bookedById: null,
        enforceOpeningTime: true,
        resolvePatient: (tx) =>
            resolveForAccount(tx, clinic.id, accountId, input.patient, input.answers),
    });
    // Online bookings return the patient view (no staff notes)
    return { token: await loadTokenView(token.id, { forPatient: true }) };
};

const LIVE = ["BOOKED", "ARRIVED", "IN_CONSULTATION", "SKIPPED"] as const;

/** The patient's tokens at every clinic: upcoming (still in line) or past. */
export const myTokens = async (accountId: string, q: MyTokensInput) => {
    const where = {
        patient: { accountId },
        ...(q.scope === "upcoming"
            ? { status: { in: [...LIVE] } }
            : q.scope === "past"
              ? { status: { notIn: [...LIVE] } }
              : {}),
    };
    return { tokens: await listTokenViews(where, { forPatient: true }) };
};

export const myToken = async (accountId: string, tokenId: string) => {
    const owned = await prisma.token.findFirst({
        where: { id: tokenId, patient: { accountId } },
        select: { id: true },
    });
    if (!owned) throw errors.notFound("Token");
    return { token: await loadTokenView(tokenId, { forPatient: true }) };
};

export const cancelMine = (accountId: string, tokenId: string, reason?: string) =>
    cancelToken(tokenId, { kind: "patient", accountId }, reason ?? "Cancelled by patient");
