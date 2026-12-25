import type { TokenStatus } from "../../../generated/prisma/client.js";

/**
 * Pure rules of the live queue (no database). The service applies them inside a lock.
 *
 *   waiting line   BOOKED (not at the clinic yet), ARRIVED, and SKIPPED patients who may still be
 *                  called again, in sortKey order
 *   callable       who "Next" may call: ARRIVED, or SKIPPED with fewer than MAX_AUTO_SKIPS skips.
 *                  BOOKED patients are not at the clinic, so the doctor never waits for them.
 */

/** After this many skips a patient leaves the line until the desk recalls them. */
export const MAX_AUTO_SKIPS = 2;

export type QueueToken = {
    id: string;
    status: TokenStatus;
    sortKey: number;
    skipCount: number;
};

export const isCallable = (t: QueueToken) =>
    t.status === "ARRIVED" || (t.status === "SKIPPED" && t.skipCount < MAX_AUTO_SKIPS);

/** Still in line (shown with a position and an estimated time). */
export const isWaiting = (t: QueueToken) => t.status === "BOOKED" || isCallable(t);

/** The waiting line in order. */
export const waitingLine = <T extends QueueToken>(tokens: T[]): T[] =>
    tokens.filter(isWaiting).sort((a, b) => a.sortKey - b.sortKey);

/** Who "Next" calls: the first callable patient in line (null = nobody here to call). */
export const nextToCall = <T extends QueueToken>(tokens: T[], excludeId?: string): T | null =>
    waitingLine(tokens).find((t) => isCallable(t) && t.id !== excludeId) ?? null;

/**
 * Seconds the doctor actually spent with a patient: called → finished, minus any break that
 * overlapped it (a pause mid-consultation is not consultation time).
 */
export const consultSeconds = (
    calledAt: Date,
    finishedAt: Date,
    breaks: { startedAt: Date; endedAt: Date | null }[],
): number => {
    const start = calledAt.getTime();
    const end = finishedAt.getTime();
    let paused = 0;
    for (const b of breaks) {
        const bs = Math.max(b.startedAt.getTime(), start);
        const be = Math.min((b.endedAt ?? finishedAt).getTime(), end);
        if (be > bs) paused += be - bs;
    }
    return Math.max(0, Math.round((end - start - paused) / 1000));
};

/** Ordinal for patients: 1 → "1st", 2 → "2nd", 13 → "13th". */
export const ordinal = (n: number) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};
