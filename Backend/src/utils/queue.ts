/**
 * Queue maths: pure functions, no database. Services load rows, call these, and save the results.
 *
 * The ETA idea (from the product brief): every time the doctor taps "Next", the time since the
 * previous call is one consultation sample. We keep a running average for today's session
 * (exponentially weighted, so recent patients count more), fall back to the doctor's history
 * early in the day, pause the clock during breaks, and show patients a RANGE, not a fake-precise minute.
 */

export const QUEUE_POLICY = {
    /** Weight of the newest consultation in the running average (0.3 = recent patients count most). */
    ewmaAlpha: 0.3,
    /** Shorter "consultations" are accidental double-taps: ignored. */
    minServiceSec: 45,
    /** One very long consultation counts as at most this × the expected time. */
    outlierFactor: 3,
    /** Samples needed before today's average fully replaces the doctor's historical median. */
    warmupSamples: 3,
    /** The patient being seen is assumed to need at least this much more time. */
    minRemainingSec: 60,
    /** Assumed pause length when the doctor pauses without saying until when. */
    defaultPauseSec: 10 * 60,
    /** Doctor is past their "back at" time but hasn't resumed: assume this much longer (re-evaluated each refresh). */
    overdueBreakGraceSec: 5 * 60,
    /** Shown range around the estimate: earliest = −15% of the wait, latest = +25%. */
    earlyFactor: 0.15,
    lateFactor: 0.25,
    /** "Please arrive by": earliest estimate minus this buffer. */
    arriveBufferSec: 10 * 60,
    /** Gap between sortKeys of consecutive tokens (room to insert urgent patients between them). */
    sortKeyStep: 1000,
    /** A skipped (absent) patient goes back this many places. */
    skipPushBack: 3,
} as const;

const MS = 1000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const maxDate = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);

// ── Service time (how long one patient takes) ────────────────────────────────

/**
 * Fold one finished consultation into the session's running average (QueueSession.avgServiceSec).
 * Ignores accidental double-taps and caps outliers so one 45-minute case doesn't wreck everyone's ETA.
 * @param prevAvgSec current average, or null if this is the first sample today
 * @param sampleSec  seconds from calledAt to completedAt (or to the next call)
 * @param expectedSec what we expected (effectiveServiceSec): the outlier cap is relative to this
 */
export const updateServiceAverage = (
    prevAvgSec: number | null,
    sampleSec: number,
    expectedSec: number,
): number | null => {
    if (!Number.isFinite(sampleSec) || sampleSec < QUEUE_POLICY.minServiceSec) return prevAvgSec;
    const sample = Math.min(
        sampleSec,
        Math.max(expectedSec, QUEUE_POLICY.minServiceSec) * QUEUE_POLICY.outlierFactor,
    );
    if (prevAvgSec === null) return Math.round(sample);
    return Math.round(QUEUE_POLICY.ewmaAlpha * sample + (1 - QUEUE_POLICY.ewmaAlpha) * prevAvgSec);
};

/**
 * The service time to plan with right now. Early in the day today's average is based on very few
 * patients, so blend it with the doctor's historical median until `warmupSamples` are served.
 */
export const effectiveServiceSec = (i: {
    sessionAvgSec: number | null;
    servedCount: number;
    doctorMedianSec?: number | null;
    doctorDefaultSec: number;
}): number => {
    const prior = i.doctorMedianSec ?? i.doctorDefaultSec;
    if (i.sessionAvgSec === null || i.servedCount <= 0) return prior;
    const w = Math.min(i.servedCount, QUEUE_POLICY.warmupSamples) / QUEUE_POLICY.warmupSamples;
    return Math.round(w * i.sessionAvgSec + (1 - w) * prior);
};

// ── ETA ──────────────────────────────────────────────────────────────────────

export type EtaInput = {
    now: Date;
    /** Tokens in line BEFORE this one, not counting the patient currently with the doctor. */
    patientsAhead: number;
    /** effectiveServiceSec(). */
    serviceSec: number;
    /** DoctorStats.noShowRate (share of called patients who are absent); capped at 50%. */
    noShowRate?: number;
    session: {
        status: "SCHEDULED" | "OPEN" | "PAUSED" | "CLOSED";
        /** Planned start as an instant: zonedTimeToUtc(date, startMinute, tz). */
        plannedStartAt: Date;
        /** DoctorStats.avgStartDelaySec: this doctor usually starts this late. */
        expectedStartDelaySec?: number;
    };
    /** The patient currently with the doctor, if any. */
    current?: { calledAt: Date } | null;
    /** Open SessionBreak while PAUSED. */
    activeBreak?: { plannedEndAt?: Date | null } | null;
    /** Planned breaks later in the session (e.g. lunch), which push estimates that fall after them. */
    upcomingBreaks?: { startAt: Date; endAt: Date }[];
};

export type EtaState = "WAITING_FOR_DOCTOR" | "ON_BREAK" | "IN_PROGRESS";

export type Eta = {
    state: EtaState;
    /** Best estimate of when this patient is called. */
    expectedAt: Date;
    /** Range to show: "between 11:40 and 12:05". */
    earliestAt: Date;
    latestAt: Date;
    /** "Please arrive by" (earliest minus a buffer, never in the past). */
    arriveBy: Date;
    /** Minutes from now to expectedAt (≥ 0). */
    waitMin: number;
};

/**
 * Estimate when a waiting patient will be called. Returns null for a closed session.
 *
 *   start   = now | doctor's expected arrival (not started) | end of current break (paused)
 *   work    = remaining time of the current patient
 *           + patientsAhead × (1 − noShowRate) × serviceSec
 *   expected = start + work, pushed back by planned breaks that begin before it
 */
export const estimateEta = (i: EtaInput): Eta | null => {
    if (i.session.status === "CLOSED") return null;
    const now = i.now;
    const service = Math.max(i.serviceSec, QUEUE_POLICY.minServiceSec);

    let state: EtaState = "IN_PROGRESS";
    let start = now;
    if (i.session.status === "SCHEDULED") {
        state = "WAITING_FOR_DOCTOR";
        const expectedArrival = new Date(
            i.session.plannedStartAt.getTime() + (i.session.expectedStartDelaySec ?? 0) * MS,
        );
        start = maxDate(now, expectedArrival);
    } else if (i.session.status === "PAUSED") {
        state = "ON_BREAK";
        const plannedEnd = i.activeBreak?.plannedEndAt ?? null;
        if (!plannedEnd) {
            start = new Date(now.getTime() + QUEUE_POLICY.defaultPauseSec * MS);
        } else if (plannedEnd.getTime() > now.getTime()) {
            start = plannedEnd;
        } else {
            // Past "back at" and still paused: don't keep promising "resuming now".
            start = new Date(now.getTime() + QUEUE_POLICY.overdueBreakGraceSec * MS);
        }
    }

    // Time the patient currently with the doctor still needs (at least a minute).
    // Elapsed is measured up to NOW, never to the (future) end of a break, which would wrongly
    // count the rest of the break as consultation time and make the estimate too early.
    let remainingCurrentSec = 0;
    if (i.current && state !== "WAITING_FOR_DOCTOR") {
        const elapsed = (now.getTime() - i.current.calledAt.getTime()) / MS;
        remainingCurrentSec = Math.max(service - elapsed, QUEUE_POLICY.minRemainingSec);
    }

    const noShow = clamp(i.noShowRate ?? 0, 0, 0.5);
    const workSec = remainingCurrentSec + Math.max(0, i.patientsAhead) * (1 - noShow) * service;

    let expectedMs = start.getTime() + workSec * MS;
    const breaks = [...(i.upcomingBreaks ?? [])].sort(
        (a, b) => a.startAt.getTime() - b.startAt.getTime(),
    );
    for (const b of breaks) {
        const bStart = b.startAt.getTime(),
            bEnd = b.endAt.getTime();
        if (bEnd <= bStart || bStart < start.getTime()) continue;
        if (bStart < expectedMs) expectedMs += bEnd - bStart;
    }

    const span = expectedMs - start.getTime();
    const expectedAt = new Date(expectedMs);
    const earliestAt = maxDate(now, new Date(expectedMs - span * QUEUE_POLICY.earlyFactor));
    const latestAt = new Date(expectedMs + span * QUEUE_POLICY.lateFactor);
    const arriveBy = maxDate(
        now,
        new Date(earliestAt.getTime() - QUEUE_POLICY.arriveBufferSec * MS),
    );
    const waitMin = Math.max(0, Math.round((expectedMs - now.getTime()) / 60_000));

    return { state, expectedAt, earliestAt, latestAt, arriveBy, waitMin };
};

// ── Queue order (sortKey) ────────────────────────────────────────────────────
// Token.tokenNumber is what's printed and never changes. Token.sortKey is the real position:
// tokens start 1000 apart, so an urgent patient or a skipped one can be slotted between two others
// without renumbering anybody.

export const initialSortKey = (tokenNumber: number): number =>
    tokenNumber * QUEUE_POLICY.sortKeyStep;

/**
 * A key strictly between `before` and `after` (either may be null = start / end of the line).
 * Returns null when there is no integer gap left; then call renumberSortKeys() for the session.
 */
export const keyBetween = (before: number | null, after: number | null): number | null => {
    if (before === null && after === null) return QUEUE_POLICY.sortKeyStep;
    if (before === null) return after! - QUEUE_POLICY.sortKeyStep;
    if (after === null) return before + QUEUE_POLICY.sortKeyStep;
    if (after - before < 2) return null;
    return before + Math.floor((after - before) / 2);
};

/**
 * New sortKey for a patient who was called but is absent: put them back `places` patients later.
 * @param waitingKeys sortKeys of the patients still waiting, in ascending order (excluding the skipped one)
 */
export const skipSortKey = (
    waitingKeys: number[],
    places: number = QUEUE_POLICY.skipPushBack,
): number | null => {
    if (waitingKeys.length === 0) return keyBetween(null, null);
    const idx = Math.min(places, waitingKeys.length) - 1;
    return keyBetween(waitingKeys[idx], waitingKeys[idx + 1] ?? null);
};

/** sortKey for an URGENT patient: straight to the front of the waiting line. */
export const urgentSortKey = (waitingKeys: number[]): number =>
    keyBetween(null, waitingKeys[0] ?? null)!;

/** Fresh, evenly spaced keys for `count` tokens (used when keyBetween runs out of room). */
export const renumberSortKeys = (count: number): number[] =>
    Array.from({ length: count }, (_, k) => (k + 1) * QUEUE_POLICY.sortKeyStep);

// ── Doctor history (DoctorStats, recomputed at session close) ────────────────

export const percentile = (values: number[], p: number): number | null => {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const rank = clamp(p, 0, 1) * (sorted.length - 1);
    const lo = Math.floor(rank),
        hi = Math.ceil(rank);
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo));
};

export const median = (values: number[]): number | null => percentile(values, 0.5);

/**
 * Summarise a doctor's recent history.
 * @param serviceSamplesSec consultation lengths (already excluding < minServiceSec)
 * @param called            tokens that were called
 * @param noShows           of those, how many never turned up
 * @param startDelaysSec    per session: startedAt − planned start (negative = early)
 */
export const computeDoctorStats = (i: {
    serviceSamplesSec: number[];
    called: number;
    noShows: number;
    startDelaysSec: number[];
}) => {
    const samples = i.serviceSamplesSec.filter((s) => s >= QUEUE_POLICY.minServiceSec);
    const delays = i.startDelaysSec.map((d) => Math.max(0, d));
    return {
        medianServiceSec: median(samples),
        p75ServiceSec: percentile(samples, 0.75),
        noShowRate: i.called > 0 ? Math.round((i.noShows / i.called) * 1000) / 1000 : 0,
        avgStartDelaySec: delays.length
            ? Math.round(delays.reduce((a, b) => a + b, 0) / delays.length)
            : 0,
        sampleSize: samples.length,
    };
};
