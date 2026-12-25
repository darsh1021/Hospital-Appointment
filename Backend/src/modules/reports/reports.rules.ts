import { type LocalDate, addDays, diffDays } from "../../utils/time.js";

/**
 * Pure helpers for reports (no database): date ranges inside the owner's history window,
 * comparison with the previous period, day-by-day series with no gaps, CSV.
 */

/** Longest range one report may cover. */
export const MAX_REPORT_DAYS = 366;
/** Default range: the last 30 days (today included). */
export const DEFAULT_REPORT_DAYS = 30;

export type DateRange = { from: LocalDate; to: LocalDate; days: number };

/**
 * The range a report really covers: what was asked (default: the last 30 days), clipped to the
 * owner's history window (Clinic.dashboardHistoryDays) and to today. `clipped` tells the screen
 * to say "showing the last N days your settings allow".
 */
export const resolveRange = (
    q: { from?: LocalDate; to?: LocalDate },
    w: { today: LocalDate; earliest: LocalDate; days: number },
): DateRange & { clipped: boolean; historyDays: number } => {
    let to = q.to ?? w.today;
    let from = q.from ?? addDays(to, -(DEFAULT_REPORT_DAYS - 1));
    if (diffDays(from, to) < 0) throw new RangeError("'from' must be on or before 'to'");
    let clipped = false;
    if (diffDays(w.today, to) > 0) to = w.today; // no reports about the future
    if (diffDays(w.earliest, from) < 0) {
        from = w.earliest;
        clipped = true;
    }
    if (diffDays(from, to) < 0) from = to; // the whole request was before the window
    if (diffDays(from, to) + 1 > MAX_REPORT_DAYS)
        throw new RangeError(`A report can cover at most ${MAX_REPORT_DAYS} days`);
    return { from, to, days: diffDays(from, to) + 1, clipped, historyDays: w.days };
};

/** The same number of days just before the range, if it is still inside the history window. */
export const previousRange = (r: DateRange, earliest: LocalDate): DateRange | null => {
    const to = addDays(r.from, -1);
    let from = addDays(r.from, -r.days);
    if (diffDays(earliest, to) < 0) return null;
    if (diffDays(earliest, from) < 0) from = earliest;
    return { from, to, days: diffDays(from, to) + 1 };
};

/** Every date from…to, in order. */
export const datesBetween = (r: { from: LocalDate; to: LocalDate }): LocalDate[] => {
    const out: LocalDate[] = [];
    for (let d = r.from; diffDays(d, r.to) >= 0; d = addDays(d, 1)) out.push(d);
    return out;
};

/** One row per date, zeros where nothing happened (so charts have no holes). */
export const fillSeries = <T extends Record<string, number>>(
    r: { from: LocalDate; to: LocalDate },
    rows: Map<LocalDate, T>,
    zero: T,
): (T & { date: LocalDate })[] =>
    datesBetween(r).map((date) => ({ date, ...zero, ...(rows.get(date) ?? {}) }));

/** % change from `before` to `now`, rounded to 1 decimal. null when there's nothing to compare with. */
export const percentChange = (now: number, before: number | null | undefined): number | null => {
    if (before === null || before === undefined) return null;
    if (before === 0) return now === 0 ? 0 : null;
    return Math.round(((now - before) / before) * 1000) / 10;
};

/** Share as a percentage, 1 decimal (0 when the whole is 0). */
export const percent = (part: number, whole: number) =>
    whole ? Math.round((part / whole) * 1000) / 10 : 0;

/** Seconds → minutes with 1 decimal (null stays null). */
export const minutes = (sec: number | null | undefined) =>
    sec === null || sec === undefined ? null : Math.round((sec / 60) * 10) / 10;

/** One CSV cell: quoted when needed; a leading = + - @ is neutralised (spreadsheet formula injection). */
export const csvCell = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    let s = v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const csvRow = (cells: unknown[]) => cells.map(csvCell).join(",");
