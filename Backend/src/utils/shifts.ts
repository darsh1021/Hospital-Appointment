import { hhmmToMinutes, minutesToHHMM } from "./time.js";

/**
 * Weekly shifts ("Mon 10:00–13:00"), used for doctors' OPD schedules and staff working hours.
 * The API speaks "HH:MM" (24-hour); the database stores minutes from local midnight.
 */

export const WEEKDAYS = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
] as const;

export const SHIFT_RULES = {
    /** Shorter shifts are almost certainly typos ("10:00–10:05"). */
    minLengthMin: 15,
    /** Per weekday, per person. */
    maxPerDay: 4,
} as const;

export type ShiftInput = { weekday: number; start: string; end: string };
export type Shift = { weekday: number; startMinute: number; endMinute: number };

const parseTime = (t: string): number | null => {
    try {
        return hhmmToMinutes(t);
    } catch {
        return null;
    }
};

/**
 * Check a whole week of shifts. Returns problems keyed by position ("3" = the 4th shift),
 * empty when everything is valid: so a form can highlight every bad row at once.
 * Rules: valid HH:MM times, weekday 0–6, end after start, at least 15 minutes,
 * no overlap with another shift on the same weekday, at most 4 shifts a day.
 */
export const shiftProblems = (shifts: ShiftInput[]): Record<string, string> => {
    const problems: Record<string, string> = {};
    const parsed: (Shift & { index: number })[] = [];

    shifts.forEach((s, index) => {
        const start = parseTime(s.start);
        const end = parseTime(s.end);
        if (!Number.isInteger(s.weekday) || s.weekday < 0 || s.weekday > 6) {
            problems[index] = "weekday must be 0 (Sunday) to 6 (Saturday)";
        } else if (start === null || end === null) {
            problems[index] = "Times must look like 09:30 (24-hour)";
        } else if (end <= start) {
            problems[index] = `End (${s.end}) must be after start (${s.start})`;
        } else if (end - start < SHIFT_RULES.minLengthMin) {
            problems[index] = `A shift must be at least ${SHIFT_RULES.minLengthMin} minutes`;
        } else {
            parsed.push({ weekday: s.weekday, startMinute: start, endMinute: end, index });
        }
    });

    for (let day = 0; day < 7; day++) {
        const sameDay = parsed
            .filter((p) => p.weekday === day)
            .sort((a, b) => a.startMinute - b.startMinute);
        if (sameDay.length > SHIFT_RULES.maxPerDay) {
            problems[sameDay[SHIFT_RULES.maxPerDay].index] =
                `At most ${SHIFT_RULES.maxPerDay} shifts on ${WEEKDAYS[day]}`;
        }
        for (let i = 1; i < sameDay.length; i++) {
            const prev = sameDay[i - 1],
                cur = sameDay[i];
            if (cur.startMinute < prev.endMinute) {
                problems[cur.index] =
                    `Overlaps ${WEEKDAYS[day]} ${minutesToHHMM(prev.startMinute)}–${minutesToHHMM(prev.endMinute)}`;
            }
        }
    }
    return problems;
};

/** "HH:MM" shifts → minutes, sorted by day and time. Call after shiftProblems() is empty. */
export const toShifts = <T extends ShiftInput>(shifts: T[]): (Omit<T, "start" | "end"> & Shift)[] =>
    shifts
        .map(({ start, end, ...rest }) => ({
            ...rest,
            startMinute: hhmmToMinutes(start),
            endMinute: hhmmToMinutes(end),
        }))
        .sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);

/** Database row → API shape: { weekday, day: "Monday", start: "10:00", end: "13:00", … }. */
export const shiftView = <T extends Shift>({ startMinute, endMinute, ...rest }: T) => ({
    ...rest,
    day: WEEKDAYS[rest.weekday],
    start: minutesToHHMM(startMinute),
    end: minutesToHHMM(endMinute),
});
