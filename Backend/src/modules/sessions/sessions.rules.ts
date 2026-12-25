import { type LocalDate, diffDays, weekdayOf, zonedTimeToUtc } from "../../utils/time.js";

/**
 * Pure rules for a doctor's sessions (OPD shifts) on one date: no database.
 *
 * A QueueSession is created lazily, the first time someone books into a shift. Until then the
 * shift is only "planned": it comes from the weekly DoctorSchedule, minus leave days, with
 * custom hours replacing the normal week for that date.
 */

export type ScheduleRow = {
    id: string;
    weekday: number;
    startMinute: number;
    endMinute: number;
    label: string | null;
    maxTokens: number | null;
    feePaiseOverride: number | null;
    effectiveFrom: Date | null; // @db.Date
    effectiveTo: Date | null;
};

export type ExceptionRow = {
    type: "CLOSED" | "CUSTOM_HOURS";
    startMinute: number | null;
    endMinute: number | null;
} | null;

export type PlannedShift = {
    scheduleId: string | null; // null = custom hours for that date
    startMinute: number;
    endMinute: number;
    label: string | null;
    shiftMaxTokens: number | null;
    feePaiseOverride: number | null;
};

const dbDateToLocal = (d: Date) => d.toISOString().slice(0, 10);

/** The shifts a doctor works on `date` (empty when on leave). Sorted by start time. */
export const plannedShifts = (
    date: LocalDate,
    schedules: ScheduleRow[],
    exception: ExceptionRow,
): PlannedShift[] => {
    if (exception?.type === "CLOSED") return [];
    if (
        exception?.type === "CUSTOM_HOURS" &&
        exception.startMinute !== null &&
        exception.endMinute !== null
    ) {
        return [
            {
                scheduleId: null,
                startMinute: exception.startMinute,
                endMinute: exception.endMinute,
                label: "Custom hours",
                shiftMaxTokens: null,
                feePaiseOverride: null,
            },
        ];
    }
    const weekday = weekdayOf(date);
    return schedules
        .filter(
            (s) =>
                s.weekday === weekday &&
                (!s.effectiveFrom || diffDays(dbDateToLocal(s.effectiveFrom), date) >= 0) &&
                (!s.effectiveTo || diffDays(date, dbDateToLocal(s.effectiveTo)) >= 0),
        )
        .sort((a, b) => a.startMinute - b.startMinute)
        .map((s) => ({
            scheduleId: s.id,
            startMinute: s.startMinute,
            endMinute: s.endMinute,
            label: s.label,
            shiftMaxTokens: s.maxTokens,
            feePaiseOverride: s.feePaiseOverride,
        }));
};

/** Token cap of a session: shift → doctor → clinic default → no cap. Snapshotted at creation. */
export const resolveCap = (
    shift: number | null,
    doctor: number | null,
    clinicDefault: number | null,
) => shift ?? doctor ?? clinicDefault ?? null;

/** Fee of a token: the shift's own fee if set, else the doctor's. Snapshotted on the token. */
export const resolveFee = (shiftOverride: number | null, doctorFee: number) =>
    shiftOverride ?? doctorFee;

export type SessionPhase = "UPCOMING" | "RUNNING" | "ENDED";

/** Where a session is in its day: ENDED once its planned end has passed or it was closed. */
export const sessionPhase = (
    now: Date,
    tz: string,
    date: LocalDate,
    startMinute: number,
    endMinute: number,
    closed: boolean,
): SessionPhase => {
    if (closed || now >= zonedTimeToUtc(date, endMinute, tz)) return "ENDED";
    return now >= zonedTimeToUtc(date, startMinute, tz) ? "RUNNING" : "UPCOMING";
};
