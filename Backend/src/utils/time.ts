/**
 * Clinic-local time helpers. The server may run in UTC; clinics live in their own timezone
 * (Clinic.timezone, default Asia/Kolkata). Rules:
 *   - Instants (createdAt, calledAt…) are JS Dates = UTC instants, stored as timestamptz.
 *   - A clinic's calendar day is a "LocalDate" string "YYYY-MM-DD" computed IN the clinic's timezone.
 *   - @db.Date columns (QueueSession.date…) are written with toDbDate("YYYY-MM-DD"), i.e. UTC midnight
 *     of that calendar date, which is how Prisma stores a DATE without shifting it.
 *   - Times of day (schedules) are minutes from local midnight: 600 = 10:00.
 * Uses only the built-in Intl API (no dependencies).
 */

export type LocalDate = string; // "YYYY-MM-DD"

export const DEFAULT_TZ = "Asia/Kolkata";
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

type ZonedParts = {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (tz: string) => {
    let f = formatters.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone: tz,
            hourCycle: "h23",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            weekday: "short",
        });
        formatters.set(tz, f);
    }
    return f;
};

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** True if `tz` is a valid IANA timezone name ("Asia/Kolkata"). */
export const isValidTimezone = (tz: string): boolean => {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

/** Wall-clock parts of an instant as seen in `tz`. weekday: 0 = Sunday … 6 = Saturday. */
export const zonedParts = (instant: Date, tz: string): ZonedParts => {
    const parts: Record<string, string> = {};
    for (const p of formatterFor(tz).formatToParts(instant)) parts[p.type] = p.value;
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second),
        weekday: WEEKDAYS[parts.weekday],
    };
};

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** The clinic's calendar date for an instant: 22 Dec 2026 23:30 IST → "2026-12-22" (even though UTC is still the 22nd/23rd). */
export const localDate = (instant: Date, tz: string): LocalDate => {
    const p = zonedParts(instant, tz);
    return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};

/** Minutes since local midnight: 10:35 → 635. */
export const localMinuteOfDay = (instant: Date, tz: string): number => {
    const p = zonedParts(instant, tz);
    return p.hour * 60 + p.minute;
};

/** Local weekday 0 = Sunday … 6 = Saturday (matches DoctorSchedule.weekday). */
export const localWeekday = (instant: Date, tz: string): number => zonedParts(instant, tz).weekday;

const parseLocalDate = (d: LocalDate) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    if (!m) throw new Error(`Invalid LocalDate "${d}" (expected YYYY-MM-DD)`);
    const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const check = new Date(Date.UTC(y, mo - 1, da));
    if (
        check.getUTCFullYear() !== y ||
        check.getUTCMonth() !== mo - 1 ||
        check.getUTCDate() !== da
    ) {
        throw new Error(`Invalid calendar date "${d}"`);
    }
    return { y, mo, da };
};

export const isLocalDate = (d: string): d is LocalDate => {
    try {
        parseLocalDate(d);
        return true;
    } catch {
        return false;
    }
};

/** Weekday of a calendar date (no timezone involved). */
export const weekdayOf = (d: LocalDate): number => {
    const { y, mo, da } = parseLocalDate(d);
    return new Date(Date.UTC(y, mo - 1, da)).getUTCDay();
};

/** "2026-12-22" + 3 → "2026-12-25". */
export const addDays = (d: LocalDate, days: number): LocalDate => {
    const { y, mo, da } = parseLocalDate(d);
    const t = new Date(Date.UTC(y, mo - 1, da) + days * DAY_MS);
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};

/** Whole days from a to b: diffDays("2026-12-22", "2026-12-25") = 3. */
export const diffDays = (a: LocalDate, b: LocalDate): number => {
    const pa = parseLocalDate(a),
        pb = parseLocalDate(b);
    return Math.round(
        (Date.UTC(pb.y, pb.mo - 1, pb.da) - Date.UTC(pa.y, pa.mo - 1, pa.da)) / DAY_MS,
    );
};

/** Offset of `tz` from UTC at that instant, in minutes (IST = +330). */
export const tzOffsetMinutes = (instant: Date, tz: string): number => {
    const p = zonedParts(instant, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / MINUTE_MS);
};

/**
 * The UTC instant of a local wall-clock time: ("2026-12-22", 600, "Asia/Kolkata") → 2026-12-22T04:30:00Z.
 * Handles DST zones too (two-pass offset correction); India has no DST.
 */
export const zonedTimeToUtc = (d: LocalDate, minuteOfDay: number, tz: string): Date => {
    const { y, mo, da } = parseLocalDate(d);
    const naive = Date.UTC(y, mo - 1, da, 0, minuteOfDay);
    let t = naive - tzOffsetMinutes(new Date(naive), tz) * MINUTE_MS;
    t = naive - tzOffsetMinutes(new Date(t), tz) * MINUTE_MS;
    return new Date(t);
};

/** Value to store in a @db.Date column for a calendar date (UTC midnight, so Prisma keeps the same date). */
export const toDbDate = (d: LocalDate): Date => {
    const { y, mo, da } = parseLocalDate(d);
    return new Date(Date.UTC(y, mo - 1, da));
};

/** Read a @db.Date column back as "YYYY-MM-DD". */
export const fromDbDate = (value: Date): LocalDate =>
    `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`;

/** 600 → "10:00", 1260 → "21:00". */
export const minutesToHHMM = (minutes: number): string => {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60)
        throw new Error(`Invalid minute-of-day ${minutes}`);
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
};

/** "10:00" → 600. Accepts "9:5"-style lenient input; rejects out-of-range values. */
export const hhmmToMinutes = (hhmm: string): number => {
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(hhmm.trim());
    if (!m) throw new Error(`Invalid time "${hhmm}" (expected HH:MM)`);
    const h = Number(m[1]),
        mi = Number(m[2]);
    if (h > 24 || mi > 59 || (h === 24 && mi !== 0)) throw new Error(`Invalid time "${hhmm}"`);
    return h * 60 + mi;
};

/** First day of the instant's local month, as a LocalDate: used for UsageRecord.periodMonth. */
export const localMonthStart = (instant: Date, tz: string): LocalDate => {
    const p = zonedParts(instant, tz);
    return `${p.year}-${pad(p.month)}-01`;
};

// ── Booking window ───────────────────────────────────────────────────────────

export type BookingWindowInput = {
    now: Date;
    tz: string;
    /** The calendar date of the session being booked. */
    sessionDate: LocalDate;
    /** Clinic.bookingOpensMinute: 0 = midnight. */
    bookingOpensMinute: number;
    /** Clinic.advanceBookingDays: 0 = same day only. */
    advanceBookingDays: number;
};

export type BookingWindowResult =
    | { open: true; opensAt: Date }
    | { open: false; reason: "PAST_DATE" | "TOO_FAR_AHEAD" | "NOT_OPEN_YET"; opensAt: Date };

/**
 * Can someone book a session on `sessionDate` right now?
 * Booking for date D opens at (D − advanceBookingDays) at bookingOpensMinute, local time.
 * With the defaults (0, 0): booking for a day opens at 00:00 that same day.
 * (Whether the session itself has already ended/closed is checked by the caller.)
 */
export const bookingWindow = (i: BookingWindowInput): BookingWindowResult => {
    if (
        !Number.isInteger(i.bookingOpensMinute) ||
        i.bookingOpensMinute < 0 ||
        i.bookingOpensMinute >= 24 * 60
    ) {
        throw new Error(`bookingOpensMinute must be 0–1439, got ${i.bookingOpensMinute}`);
    }
    if (
        !Number.isInteger(i.advanceBookingDays) ||
        i.advanceBookingDays < 0 ||
        i.advanceBookingDays > 365
    ) {
        throw new Error(`advanceBookingDays must be 0–365, got ${i.advanceBookingDays}`);
    }
    const today = localDate(i.now, i.tz);
    const opensAt = zonedTimeToUtc(
        addDays(i.sessionDate, -i.advanceBookingDays),
        i.bookingOpensMinute,
        i.tz,
    );
    const daysAhead = diffDays(today, i.sessionDate);
    if (daysAhead < 0) return { open: false, reason: "PAST_DATE", opensAt };
    if (daysAhead > i.advanceBookingDays) return { open: false, reason: "TOO_FAR_AHEAD", opensAt };
    if (i.now.getTime() < opensAt.getTime())
        return { open: false, reason: "NOT_OPEN_YET", opensAt };
    return { open: true, opensAt };
};

/** Calendar dates a patient may book right now: today … today + advanceBookingDays. */
export const bookableDates = (now: Date, tz: string, advanceBookingDays: number): LocalDate[] => {
    const today = localDate(now, tz);
    return Array.from({ length: advanceBookingDays + 1 }, (_, k) => addDays(today, k));
};
