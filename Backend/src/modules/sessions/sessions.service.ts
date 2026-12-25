import type { Prisma, QueueSession } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import { errors } from "../../utils/errors.js";
import {
    type LocalDate,
    fromDbDate,
    localDate,
    minutesToHHMM,
    toDbDate,
} from "../../utils/time.js";
import {
    type PlannedShift,
    plannedShifts,
    resolveCap,
    resolveFee,
    sessionPhase,
} from "./sessions.rules.js";

/**
 * A doctor's sessions on a date: planned shifts (from the weekly schedule and leave days) merged
 * with the QueueSession rows already created by bookings. Sessions are created lazily by
 * getOrCreateSession(), the first time someone books into a shift.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export type ClinicForSessions = {
    id: string;
    timezone: string;
    defaultMaxTokensPerSession: number | null;
};

export type DoctorForSessions = {
    id: string;
    displayName: string;
    feePaise: number;
    maxTokensPerSession: number | null;
};

/** The doctor's planned shifts for the date (weekly schedule, leave day, custom hours). */
export const planForDate = async (db: Db, doctorId: string, date: LocalDate) => {
    const [schedules, exception] = await Promise.all([
        db.doctorSchedule.findMany({ where: { doctorId, isActive: true } }),
        db.scheduleException.findFirst({ where: { doctorId, date: toDbDate(date) } }),
    ]);
    return { shifts: plannedShifts(date, schedules, exception), exception };
};

/**
 * The session for doctor + date + shift start, creating it from the plan if it doesn't exist yet.
 * Safe when two bookings arrive at once: the insert is ON CONFLICT DO NOTHING, then both read
 * the same row. The token cap is snapshotted now, so later setting changes never alter it.
 */
export const getOrCreateSession = async (
    db: Db,
    clinic: ClinicForSessions,
    doctor: DoctorForSessions,
    date: LocalDate,
    startMinute: number,
): Promise<{ session: QueueSession; shift: PlannedShift | null }> => {
    const key = {
        doctorId_date_startMinute: { doctorId: doctor.id, date: toDbDate(date), startMinute },
    };
    const existing = await db.queueSession.findUnique({ where: key });
    const { shifts } = await planForDate(db, doctor.id, date);
    const shift = shifts.find((s) => s.startMinute === startMinute) ?? null;
    if (existing) return { session: existing, shift };

    if (!shift) {
        throw errors.bookingClosed(
            `${doctor.displayName} has no session at ${minutesToHHMM(startMinute)} on ${date}.`,
            {
                reason: "NO_SUCH_SESSION",
            },
        );
    }
    await db.queueSession.createMany({
        data: [
            {
                clinicId: clinic.id,
                doctorId: doctor.id,
                scheduleId: shift.scheduleId,
                date: toDbDate(date),
                startMinute: shift.startMinute,
                endMinute: shift.endMinute,
                maxTokens: resolveCap(
                    shift.shiftMaxTokens,
                    doctor.maxTokensPerSession,
                    clinic.defaultMaxTokensPerSession,
                ),
            },
        ],
        skipDuplicates: true,
    });
    return { session: await db.queueSession.findUniqueOrThrow({ where: key }), shift };
};

const ACTIVE_TOKEN = { status: { not: "CANCELLED" as const } };

/**
 * The reception board for one day: every active doctor with their sessions (planned and
 * created), how many tokens each has, the cap and the phase (UPCOMING / RUNNING / ENDED).
 */
export const dayBoard = async (
    clinic: ClinicForSessions,
    date: LocalDate,
    doctorId?: string,
    now = new Date(),
) => {
    const doctors = await prisma.doctor.findMany({
        where: { clinicId: clinic.id, isActive: true, ...(doctorId ? { id: doctorId } : {}) },
        orderBy: { displayName: "asc" },
    });
    const sessions = await prisma.queueSession.findMany({
        where: {
            clinicId: clinic.id,
            date: toDbDate(date),
            doctorId: { in: doctors.map((d) => d.id) },
        },
        include: { _count: { select: { tokens: { where: ACTIVE_TOKEN } } } },
    });

    const result = [];
    for (const d of doctors) {
        const { shifts, exception } = await planForDate(prisma, d.id, date);
        const created = sessions.filter((s) => s.doctorId === d.id);
        const starts = new Set([
            ...shifts.map((s) => s.startMinute),
            ...created.map((s) => s.startMinute),
        ]);
        const rows = [...starts]
            .sort((a, b) => a - b)
            .map((start) => {
                const plan = shifts.find((s) => s.startMinute === start) ?? null;
                const s = created.find((x) => x.startMinute === start) ?? null;
                const endMinute = s?.endMinute ?? plan!.endMinute;
                const maxTokens = s
                    ? s.maxTokens
                    : resolveCap(
                          plan!.shiftMaxTokens,
                          d.maxTokensPerSession,
                          clinic.defaultMaxTokensPerSession,
                      );
                const booked = s?._count.tokens ?? 0;
                return {
                    sessionId: s?.id ?? null,
                    start: minutesToHHMM(start),
                    end: minutesToHHMM(endMinute),
                    label: plan?.label ?? null,
                    status: s?.status ?? "SCHEDULED",
                    phase: sessionPhase(
                        now,
                        clinic.timezone,
                        date,
                        start,
                        endMinute,
                        s?.status === "CLOSED",
                    ),
                    tokensBooked: booked,
                    maxTokens,
                    remaining: maxTokens === null ? null : Math.max(0, maxTokens - booked),
                    feePaise: resolveFee(plan?.feePaiseOverride ?? null, d.feePaise),
                    /** A session created before the schedule changed keeps running. */
                    removedFromSchedule: !!s && !plan,
                };
            });
        result.push({
            doctor: { id: d.id, displayName: d.displayName, specialty: d.specialty },
            dayOff: exception?.type === "CLOSED" ? { reason: exception.reason } : null,
            sessions: rows,
        });
    }
    return { date, today: localDate(now, clinic.timezone), doctors: result };
};

export const sessionDate = (s: { date: Date }) => fromDbDate(s.date);
