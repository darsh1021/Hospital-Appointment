import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import { errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import { hhmmToMinutes, localDate, toDbDate } from "../../utils/time.js";
import { type Actor, recordAudit } from "../audit/audit.service.js";
import { resolveForDesk } from "../patients/patients.service.js";
import { dayBoard } from "../sessions/sessions.service.js";
import {
    cancelToken,
    checkInToken,
    issueToken,
    listTokenViews,
    loadTokenView,
} from "./booking.engine.js";
import { assertInHistory, historyWindow } from "./history.js";
import type {
    CheckInInput,
    DayBoardInput,
    DeskBookingInput,
    ListTokensInput,
    RecordPaymentInput,
} from "./bookings.validation.js";

/**
 * The reception desk. Bookings go through the same booking engine as online ones (same caps and
 * rules); the desk may additionally book before the opening time, mark walk-ins as arrived,
 * give URGENT priority and take payment on the spot (cash / UPI / card: the "offline payment").
 */

const today = (a: ClinicAccess) => localDate(new Date(), a.timezone);

export const bookAtDesk = async (a: ClinicAccess, actor: Actor, input: DeskBookingInput) => {
    const token = await issueToken({
        clinicId: a.clinicId,
        doctorId: input.doctorId,
        date: input.date ?? today(a),
        startMinute: hhmmToMinutes(input.start),
        source: input.source,
        priority: input.priority,
        bookedById: actor.userId,
        notes: input.notes,
        enforceOpeningTime: false,
        resolvePatient: (tx) => resolveForDesk(tx, a.clinicId, input.patient, input.answers),
        payment: input.payment ? { ...input.payment, collectedByUserId: actor.userId } : undefined,
    });
    return { token };
};

/** The day's tokens, in queue order (filter by doctor, session or status). */
export const listTokens = async (a: ClinicAccess, q: ListTokensInput) => {
    const date = q.date ?? today(a);
    assertInHistory(await historyWindow(a.clinicId), date);
    const tokens = await listTokenViews({
        clinicId: a.clinicId,
        session: { date: toDbDate(date), ...(q.doctorId ? { doctorId: q.doctorId } : {}) },
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        ...(q.status ? { status: q.status } : {}),
    });
    return { date, tokens };
};

export const getToken = async (a: ClinicAccess, tokenId: string) => {
    const t = await prisma.token.findFirst({
        where: { id: tokenId, clinicId: a.clinicId },
        select: { id: true },
    });
    if (!t) throw errors.notFound("Token");
    return { token: await loadTokenView(tokenId) };
};

export const cancelAtDesk = (a: ClinicAccess, actor: Actor, tokenId: string, reason: string) =>
    cancelToken(tokenId, { kind: "staff", userId: actor.userId, clinicId: a.clinicId }, reason);

/** The receptionist takes the fee (or part of it) in cash / UPI / card and marks it paid. */
export const recordPayment = async (
    a: ClinicAccess,
    actor: Actor,
    tokenId: string,
    input: RecordPaymentInput,
) => {
    const { token } = await getToken(a, tokenId);
    if (token.status === "CANCELLED") throw errors.conflict("This token was cancelled.");
    const due = token.payment.duePaise;
    if (due === 0)
        throw errors.conflict("Nothing is due on this token.", { payment: token.payment });
    const amount = input.amountPaise ?? due;
    if (amount <= 0 || amount > due) {
        throw errors.validation({
            amountPaise: `Enter an amount between 1 and ${due} paise (${formatINR(due)} is due).`,
        });
    }

    await prisma.payment.create({
        data: {
            clinicId: a.clinicId,
            tokenId,
            amountPaise: amount,
            method: input.method,
            status: "PAID",
            collectedByUserId: actor.userId,
            remarks: input.remarks ?? null,
            paidAt: new Date(),
        },
    });
    await recordAudit({
        clinicId: a.clinicId,
        actorUserId: actor.userId,
        action: "token.payment.record",
        entityType: "Token",
        entityId: tokenId,
        diff: { method: input.method, amountPaise: amount },
        ip: actor.ip,
    });
    return { token: await loadTokenView(tokenId) };
};

/** The reception board: every doctor's sessions for the day with counts, caps and phase. */
export const getDayBoard = async (a: ClinicAccess, q: DayBoardInput) => {
    const clinic = await prisma.clinic.findUniqueOrThrow({
        where: { id: a.clinicId },
        select: { id: true, timezone: true, defaultMaxTokensPerSession: true },
    });
    const date = q.date ?? today(a);
    assertInHistory(await historyWindow(a.clinicId), date);
    return dayBoard(clinic, date, q.doctorId);
};

/**
 * Check in an online patient who has reached the desk: BOOKED → ARRIVED, and take the fee now if
 * they pay here (the usual flow until online payment is switched on).
 */
export const checkIn = async (
    a: ClinicAccess,
    actor: Actor,
    tokenId: string,
    input: CheckInInput,
) => {
    await checkInToken(a.clinicId, tokenId, actor.userId);
    const { token } = await getToken(a, tokenId);
    if (input.payment && token.payment.duePaise > 0) {
        return recordPayment(a, actor, tokenId, {
            method: input.payment.method,
            amountPaise: input.payment.amountPaise,
        });
    }
    return { token };
};
