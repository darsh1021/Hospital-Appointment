import type {
    BookingSource,
    Patient,
    PaymentMethod,
    Prisma,
    TokenPriority,
} from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import { queueEvents } from "../../realtime/queue-events.js";
import { canWrite, subscriptionState } from "../../middleware/clinicAccess.js";
import { generatePublicCode } from "../../utils/crypto.js";
import { AppError, errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import { initialSortKey, urgentSortKey } from "../../utils/queue.js";
import {
    type LocalDate,
    bookingWindow,
    fromDbDate,
    minutesToHHMM,
    toDbDate,
    zonedTimeToUtc,
} from "../../utils/time.js";
import { effectiveAdvanceDays } from "../entitlements/entitlements.rules.js";
import { getEntitlements } from "../entitlements/entitlements.service.js";
import { sessionPhase } from "../sessions/sessions.rules.js";
import { getOrCreateSession } from "../sessions/sessions.service.js";

/**
 * The booking engine: the ONE place a token is issued or cancelled, used by online booking and
 * by the reception desk alike, so both follow exactly the same rules:
 *
 *   1. the clinic is open for business (subscription active)
 *   2. the booking window is open (midnight by default; future days up to the owner's setting,
 *      never more than the plan's maxAdvanceBookingDays)
 *   3. the doctor works that shift (weekly schedule, minus leave days, plus custom hours)
 *      and it hasn't ended
 *   4. one patient, one live token per session; the owner's tokens-per-phone-per-day limit
 *   5. the session's token cap (shift → doctor → clinic default)
 *   6. the plan's daily cap per clinic (maxTokensPerDayPerClinic, incl. custom deals)
 *
 * Steps 3–6 and numbering run inside one transaction holding a lock for (clinic, date), so two
 * bookings at the same instant can't get the same number or squeeze past a cap together.
 */

type Tx = Prisma.TransactionClient;

export type IssueTokenInput = {
    clinicId: string;
    doctorId: string;
    date: LocalDate;
    startMinute: number;
    source: BookingSource;
    priority?: TokenPriority;
    bookedById: string | null;
    notes?: string;
    /** Online booking must wait for the opening time; the desk may book a day's token early. */
    enforceOpeningTime: boolean;
    /** Finds or creates the patient (inside the same transaction). */
    resolvePatient: (tx: Tx) => Promise<Patient>;
    /** Money taken at the desk with the booking. */
    payment?: {
        method: Exclude<PaymentMethod, "GATEWAY">;
        amountPaise?: number;
        collectedByUserId: string;
    };
    now?: Date;
};

/** Tokens that still hold a place: everything but CANCELLED. */
const HOLDS_A_PLACE = { status: { not: "CANCELLED" as const } };
/** A patient already "has a token" in a session unless it was cancelled, finished, or missed. */
const LIVE_STATUSES = ["BOOKED", "ARRIVED", "IN_CONSULTATION", "SKIPPED"] as const;

const closedMessages = {
    PAST_DATE: "That day has passed.",
    TOO_FAR_AHEAD: "Booking for that day hasn't opened yet.",
    NOT_OPEN_YET: "Booking for that day hasn't opened yet.",
} as const;

export const issueToken = async (input: IssueTokenInput) => {
    const now = input.now ?? new Date();

    const clinic = await prisma.clinic.findUnique({
        where: { id: input.clinicId },
        include: {
            organization: {
                select: {
                    id: true,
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
    if (!canWrite(subscriptionState(clinic.organization.subscriptions[0] ?? null, now))) {
        throw errors.bookingClosed("This clinic isn't taking bookings right now.", {
            reason: "CLINIC_UNAVAILABLE",
        });
    }

    const doctor = await prisma.doctor.findFirst({
        where: { id: input.doctorId, clinicId: clinic.id, isActive: true },
    });
    if (!doctor) throw errors.notFound("Doctor");

    // 2. Booking window: the owner's advance-days setting, capped by the plan
    const entitlements = await getEntitlements(clinic.organizationId, now);
    const window = bookingWindow({
        now,
        tz: clinic.timezone,
        sessionDate: input.date,
        bookingOpensMinute: clinic.bookingOpensMinute,
        advanceBookingDays: effectiveAdvanceDays(
            clinic.advanceBookingDays,
            entitlements.limits.maxAdvanceBookingDays,
        ),
    });
    if (!window.open && (window.reason !== "NOT_OPEN_YET" || input.enforceOpeningTime)) {
        throw errors.bookingClosed(closedMessages[window.reason], {
            reason: window.reason,
            opensAt: window.opensAt.toISOString(),
        });
    }
    const dailyCap = entitlements.limits.maxTokensPerDayPerClinic;

    const tokenId = await prisma.$transaction(
        async (tx) => {
            // One booking at a time per clinic + day: numbers and caps stay exact under load.
            await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtext(${`book:${clinic.id}:${input.date}`}))) l`;

            // 3. The shift exists and hasn't ended
            const { session, shift } = await getOrCreateSession(
                tx,
                clinic,
                doctor,
                input.date,
                input.startMinute,
            );
            const phase = sessionPhase(
                now,
                clinic.timezone,
                input.date,
                session.startMinute,
                session.endMinute,
                session.status === "CLOSED",
            );
            if (phase === "ENDED") {
                throw errors.bookingClosed(
                    `${doctor.displayName}'s ${minutesToHHMM(session.startMinute)} session has ended.`,
                    {
                        reason: "SESSION_ENDED",
                    },
                );
            }

            const patient = await input.resolvePatient(tx);

            // 4. One live token per patient per session
            const already = await tx.token.findFirst({
                where: {
                    sessionId: session.id,
                    patientId: patient.id,
                    status: { in: [...LIVE_STATUSES] },
                },
                select: { tokenNumber: true, publicCode: true },
            });
            if (already) {
                throw errors.conflict(
                    `A patient named ${patient.name} is already booked in this session (token #${already.tokenNumber}) on this mobile number. Use a different name if this is someone else.`,
                    {
                        reason: "ALREADY_BOOKED",
                        tokenNumber: already.tokenNumber,
                        publicCode: already.publicCode,
                    },
                );
            }

            // 4b. Owner's limit per mobile number per day (all family members, online + desk)
            if (patient.accountId && clinic.maxTokensPerPhonePerDay !== null) {
                const onThisPhone = await tx.token.count({
                    where: {
                        clinicId: clinic.id,
                        session: { date: toDbDate(input.date) },
                        patient: { accountId: patient.accountId },
                        ...HOLDS_A_PLACE,
                    },
                });
                if (onThisPhone >= clinic.maxTokensPerPhonePerDay) {
                    throw errors.conflict(
                        `This mobile number already has ${onThisPhone} token${onThisPhone === 1 ? "" : "s"} for ${input.date}. The clinic allows ${clinic.maxTokensPerPhonePerDay} per mobile number per day.`,
                        {
                            reason: "PHONE_DAILY_LIMIT",
                            max: clinic.maxTokensPerPhonePerDay,
                            used: onThisPhone,
                        },
                    );
                }
            }

            // 5. Session cap
            if (session.maxTokens !== null) {
                const inSession = await tx.token.count({
                    where: { sessionId: session.id, ...HOLDS_A_PLACE },
                });
                if (inSession >= session.maxTokens) throw errors.sessionFull(session.maxTokens);
            }

            // 6. Plan's daily cap for the whole clinic
            if (dailyCap !== null) {
                const inClinicToday = await tx.token.count({
                    where: {
                        clinicId: clinic.id,
                        session: { date: toDbDate(input.date) },
                        ...HOLDS_A_PLACE,
                    },
                });
                if (inClinicToday >= dailyCap) {
                    throw errors.planLimit(
                        `The clinic has reached today's limit of ${dailyCap} tokens for its plan.`,
                        {
                            limit: "maxTokensPerDayPerClinic",
                            max: dailyCap,
                            used: inClinicToday,
                        },
                    );
                }
            }

            // Token number: atomic counter on the session (numbers are never reused, even after cancellations)
            const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
                UPDATE "QueueSession" SET "nextTokenNumber" = "nextTokenNumber" + 1, "updatedAt" = now()
                WHERE id = ${session.id} RETURNING "nextTokenNumber" - 1 AS n`;
            const tokenNumber = Number(n);

            const priority = input.priority ?? "NORMAL";
            let sortKey = initialSortKey(tokenNumber);
            if (priority === "URGENT") {
                const waiting = await tx.token.findMany({
                    where: { sessionId: session.id, status: { in: ["BOOKED", "ARRIVED"] } },
                    orderBy: { sortKey: "asc" },
                    select: { sortKey: true },
                });
                sortKey = urgentSortKey(waiting.map((w) => w.sortKey));
            }

            let publicCode = generatePublicCode();
            while (await tx.token.findUnique({ where: { publicCode }, select: { id: true } }))
                publicCode = generatePublicCode();

            const feePaise = shift?.feePaiseOverride ?? doctor.feePaise;
            const walkIn = input.source === "WALK_IN";
            const token = await tx.token.create({
                data: {
                    clinicId: clinic.id,
                    sessionId: session.id,
                    patientId: patient.id,
                    tokenNumber,
                    sortKey,
                    publicCode,
                    source: input.source,
                    priority,
                    status: walkIn ? "ARRIVED" : "BOOKED",
                    arrivedAt: walkIn ? now : null,
                    feePaise,
                    bookedById: input.bookedById,
                    notes: input.notes ?? null,
                },
            });
            await tx.queueEvent.create({
                data: {
                    clinicId: clinic.id,
                    sessionId: session.id,
                    tokenId: token.id,
                    type: "TOKEN_BOOKED",
                    actorUserId: input.bookedById,
                    meta: { tokenNumber, source: input.source, priority },
                },
            });
            if (input.payment) {
                await tx.payment.create({
                    data: {
                        clinicId: clinic.id,
                        tokenId: token.id,
                        amountPaise: input.payment.amountPaise ?? feePaise,
                        method: input.payment.method,
                        status: "PAID",
                        collectedByUserId: input.payment.collectedByUserId,
                        paidAt: now,
                    },
                });
            }
            return token.id;
        },
        { timeout: 15_000 },
    );

    const view = await loadTokenView(tokenId);
    queueEvents.publish({
        clinicId: clinic.id,
        sessionId: view.session.id,
        action: "BOOKED",
        tokenId,
        at: new Date(),
    });
    return view;
};

// ── Reading a token ──────────────────────────────────────────────────────────

const tokenInclude = {
    clinic: { select: { id: true, name: true, slug: true } },
    session: {
        select: {
            id: true,
            date: true,
            startMinute: true,
            endMinute: true,
            status: true,
            doctorId: true,
        },
    },
    patient: { include: { account: { select: { phone: true } } } },
    payments: true,
} satisfies Prisma.TokenInclude;

type TokenRow = Prisma.TokenGetPayload<{ include: typeof tokenInclude }>;

/** Paid so far (net of refunds) and a simple status for screens. */
const paymentSummary = (t: TokenRow) => {
    const paidPaise = t.payments
        .filter((p) => p.status === "PAID" || p.status === "PARTIALLY_REFUNDED")
        .reduce((sum, p) => sum + p.amountPaise - p.refundedPaise, 0);
    const status =
        t.feePaise === 0
            ? "FREE"
            : paidPaise >= t.feePaise
              ? "PAID"
              : paidPaise > 0
                ? "PARTIAL"
                : "UNPAID";
    return { status, paidPaise, duePaise: Math.max(0, t.feePaise - paidPaise) };
};

export const toTokenView = (
    t: TokenRow,
    doctorName: string,
    opts: { forPatient?: boolean } = {},
) => {
    const pay = paymentSummary(t);
    return {
        id: t.id,
        tokenNumber: t.tokenNumber,
        publicCode: t.publicCode,
        trackPath: `/track/${t.publicCode}`,
        status: t.status,
        priority: t.priority,
        source: t.source,
        date: fromDbDate(t.session.date),
        session: {
            id: t.session.id,
            start: minutesToHHMM(t.session.startMinute),
            end: minutesToHHMM(t.session.endMinute),
            status: t.session.status,
        },
        clinic: t.clinic,
        doctor: { id: t.session.doctorId, displayName: doctorName },
        patient: {
            id: t.patient.id,
            name: t.patient.name,
            ...(opts.forPatient
                ? {}
                : { phone: t.patient.account?.phone ?? null, fileNumber: t.patient.fileNumber }),
        },
        fee: { feePaise: t.feePaise, fee: formatINR(t.feePaise) },
        payment: { status: pay.status, paidPaise: pay.paidPaise, duePaise: pay.duePaise },
        notes: opts.forPatient ? undefined : t.notes,
        bookedAt: t.bookedAt,
        arrivedAt: t.arrivedAt,
        cancelledAt: t.cancelledAt,
        cancelReason: t.cancelReason,
    };
};

export const loadTokenView = async (tokenId: string, opts: { forPatient?: boolean } = {}) => {
    const t = await prisma.token.findUniqueOrThrow({
        where: { id: tokenId },
        include: tokenInclude,
    });
    const doctor = await prisma.doctor.findUniqueOrThrow({
        where: { id: t.session.doctorId },
        select: { displayName: true },
    });
    return toTokenView(t, doctor.displayName, opts);
};

export const listTokenViews = async (
    where: Prisma.TokenWhereInput,
    opts: { forPatient?: boolean } = {},
) => {
    const tokens = await prisma.token.findMany({
        where,
        include: tokenInclude,
        orderBy: [
            { session: { date: "asc" } },
            { session: { startMinute: "asc" } },
            { sortKey: "asc" },
        ],
    });
    const doctors = await prisma.doctor.findMany({
        where: { id: { in: [...new Set(tokens.map((t) => t.session.doctorId))] } },
        select: { id: true, displayName: true },
    });
    const names = new Map(doctors.map((d) => [d.id, d.displayName]));
    return tokens.map((t) => toTokenView(t, names.get(t.session.doctorId) ?? "", opts));
};

// ── Cancelling ───────────────────────────────────────────────────────────────

export type Canceller =
    { kind: "patient"; accountId: string } | { kind: "staff"; userId: string; clinicId: string };

/**
 * Cancel a token that hasn't been seen yet. Patients may cancel BOOKED / ARRIVED tokens of their
 * own; staff may also cancel SKIPPED ones. The number is never reused. If money was paid, the
 * response says so (refunds come with the payments module).
 */
export const cancelToken = async (
    tokenId: string,
    by: Canceller,
    reason: string | undefined,
    now = new Date(),
) => {
    const token = await prisma.token.findUnique({
        where: { id: tokenId },
        include: {
            patient: { select: { accountId: true } },
            session: { select: { id: true, status: true, date: true, startMinute: true } },
            clinic: { select: { timezone: true, cancellationCutoffMinutes: true } },
        },
    });
    const mine =
        token &&
        (by.kind === "patient"
            ? token.patient.accountId === by.accountId
            : token.clinicId === by.clinicId);
    if (!token || !mine) throw errors.notFound("Token");

    // The clinic owner's online cancellation cutoff (the desk can always cancel)
    const cutoff = token.clinic.cancellationCutoffMinutes;
    if (by.kind === "patient" && cutoff !== null) {
        const startsAt = zonedTimeToUtc(
            fromDbDate(token.session.date),
            token.session.startMinute,
            token.clinic.timezone,
        );
        const closesAt = new Date(startsAt.getTime() - cutoff * 60_000);
        if (now >= closesAt) {
            throw new AppError(
                409,
                "CONFLICT",
                cutoff === 0
                    ? "Online cancellation has closed: the session has started. Please call the clinic."
                    : `Online cancellation closes ${cutoff} minutes before the session starts. Please call the clinic.`,
                { reason: "CANCELLATION_CUTOFF", closedAt: closesAt.toISOString() },
            );
        }
    }

    const allowed =
        by.kind === "patient" ? ["BOOKED", "ARRIVED"] : ["BOOKED", "ARRIVED", "SKIPPED"];
    const { count } = await prisma.token.updateMany({
        where: { id: tokenId, status: { in: allowed as ("BOOKED" | "ARRIVED" | "SKIPPED")[] } },
        data: { status: "CANCELLED", cancelledAt: now, cancelReason: reason ?? null },
    });
    if (count !== 1) {
        throw new AppError(
            409,
            "CONFLICT",
            `This token can't be cancelled now (it is ${token.status.toLowerCase().replace("_", " ")}).`,
            {
                status: token.status,
            },
        );
    }
    await prisma.queueEvent.create({
        data: {
            clinicId: token.clinicId,
            sessionId: token.sessionId,
            tokenId,
            type: "TOKEN_CANCELLED",
            actorUserId: by.kind === "staff" ? by.userId : null,
            meta: { by: by.kind, reason: reason ?? null },
        },
    });
    queueEvents.publish({
        clinicId: token.clinicId,
        sessionId: token.sessionId,
        action: "CANCELLED",
        tokenId,
        at: now,
    });
    const view = await loadTokenView(tokenId, { forPatient: by.kind === "patient" });
    return { token: view, refundDue: view.payment.paidPaise > 0 ? view.payment.paidPaise : 0 };
};

// ── Checking in ──────────────────────────────────────────────────────────────

/**
 * The patient has reached the clinic: BOOKED → ARRIVED. Online patients are checked in by the
 * receptionist (usually while taking the fee). Walk-ins are already ARRIVED when booked.
 * Only arrived patients will be called by the queue.
 */
export const checkInToken = async (
    clinicId: string,
    tokenId: string,
    actorUserId: string,
    now = new Date(),
) => {
    const token = await prisma.token.findFirst({
        where: { id: tokenId, clinicId },
        include: { session: { select: { status: true } } },
    });
    if (!token) throw errors.notFound("Token");
    if (token.session.status === "CLOSED") throw errors.conflict("This session is already closed.");

    const { count } = await prisma.token.updateMany({
        where: { id: tokenId, status: "BOOKED" },
        data: { status: "ARRIVED", arrivedAt: now },
    });
    if (count !== 1) {
        throw errors.conflict(
            `This token can't be checked in (it is ${token.status.toLowerCase().replace("_", " ")}).`,
            {
                status: token.status,
            },
        );
    }
    await prisma.queueEvent.create({
        data: { clinicId, sessionId: token.sessionId, tokenId, type: "TOKEN_ARRIVED", actorUserId },
    });
    queueEvents.publish({
        clinicId,
        sessionId: token.sessionId,
        action: "CHECKED_IN",
        tokenId,
        at: now,
    });
};
