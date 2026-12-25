import { describe, expect, it } from "vitest";
import {
    QUEUE_POLICY,
    computeDoctorStats,
    effectiveServiceSec,
    estimateEta,
    initialSortKey,
    keyBetween,
    median,
    percentile,
    renumberSortKeys,
    skipSortKey,
    updateServiceAverage,
    urgentSortKey,
} from "../../../src/utils/queue.js";

const at = (hhmm: string) => new Date(`2026-12-22T${hhmm}:00+05:30`);
const min = (m: number) => m * 60;

describe("service-time average (doctor taps Next)", () => {
    it("first sample becomes the average", () => {
        expect(updateServiceAverage(null, 480, 480)).toBe(480);
    });

    it("weights recent patients more (EWMA α=0.3)", () => {
        expect(updateServiceAverage(480, 600, 480)).toBe(Math.round(0.3 * 600 + 0.7 * 480)); // 516
    });

    it("ignores accidental double-taps under 45s", () => {
        expect(updateServiceAverage(480, 10, 480)).toBe(480);
        expect(updateServiceAverage(null, 10, 480)).toBeNull();
    });

    it("caps outliers at 3× the expected time", () => {
        // a 60-minute case with 8-minute expected counts as 24 minutes
        expect(updateServiceAverage(480, min(60), 480)).toBe(Math.round(0.3 * 1440 + 0.7 * 480));
    });

    it("blends with the doctor's history until 3 patients are served", () => {
        const base = { sessionAvgSec: 900, doctorMedianSec: 450, doctorDefaultSec: 600 };
        expect(effectiveServiceSec({ ...base, servedCount: 0 })).toBe(450);
        expect(effectiveServiceSec({ ...base, servedCount: 1 })).toBe(600); // 1/3·900 + 2/3·450
        expect(effectiveServiceSec({ ...base, servedCount: 5 })).toBe(900);
        expect(
            effectiveServiceSec({ sessionAvgSec: null, servedCount: 0, doctorDefaultSec: 600 }),
        ).toBe(600);
    });
});

describe("ETA", () => {
    const open = { status: "OPEN" as const, plannedStartAt: at("10:00") };

    it("next in line: just the current patient's remaining time", () => {
        const eta = estimateEta({
            now: at("11:20"),
            patientsAhead: 0,
            serviceSec: min(8),
            session: open,
            current: { calledAt: at("11:17") },
        })!;
        expect(eta.state).toBe("IN_PROGRESS");
        expect(eta.waitMin).toBe(5);
    });

    it("token #15 with 4 ahead at 8 min each ≈ 37 min", () => {
        const eta = estimateEta({
            now: at("11:20"),
            patientsAhead: 4,
            serviceSec: min(8),
            session: open,
            current: { calledAt: at("11:15") },
        })!;
        expect(eta.waitMin).toBe(3 + 32); // 3 min left on current + 4 × 8
        expect(eta.earliestAt.getTime()).toBeLessThan(eta.expectedAt.getTime());
        expect(eta.latestAt.getTime()).toBeGreaterThan(eta.expectedAt.getTime());
        expect(eta.arriveBy.getTime()).toBeLessThanOrEqual(eta.earliestAt.getTime());
    });

    it("current patient over time still counts at least 1 minute", () => {
        const eta = estimateEta({
            now: at("11:40"),
            patientsAhead: 0,
            serviceSec: min(8),
            session: open,
            current: { calledAt: at("11:20") },
        })!;
        expect(eta.waitMin).toBe(1);
    });

    it("discounts expected no-shows", () => {
        const base = { now: at("11:00"), patientsAhead: 10, serviceSec: min(6), session: open };
        expect(estimateEta(base)!.waitMin).toBe(60);
        expect(estimateEta({ ...base, noShowRate: 0.1 })!.waitMin).toBe(54);
    });

    it("doctor not arrived: counts from planned start + usual delay", () => {
        const eta = estimateEta({
            now: at("09:00"),
            patientsAhead: 2,
            serviceSec: min(10),
            session: {
                status: "SCHEDULED",
                plannedStartAt: at("10:00"),
                expectedStartDelaySec: min(15),
            },
        })!;
        expect(eta.state).toBe("WAITING_FOR_DOCTOR");
        expect(eta.expectedAt.toISOString()).toBe(at("10:35").toISOString()); // 10:15 + 2 × 10
    });

    it("on break: clock restarts when the break ends (lunch pause)", () => {
        const eta = estimateEta({
            now: at("13:10"),
            patientsAhead: 1,
            serviceSec: min(10),
            session: { status: "PAUSED", plannedStartAt: at("10:00") },
            activeBreak: { plannedEndAt: at("14:00") },
        })!;
        expect(eta.state).toBe("ON_BREAK");
        expect(eta.expectedAt.toISOString()).toBe(at("14:10").toISOString());
    });

    it("paused mid-consultation: break time is not counted as consultation time", () => {
        // called 13:05 (10-min consults), paused at 13:08 until 14:00 → current patient still needs ~7 min after the break
        const eta = estimateEta({
            now: at("13:08"),
            patientsAhead: 0,
            serviceSec: min(10),
            session: { status: "PAUSED", plannedStartAt: at("10:00") },
            activeBreak: { plannedEndAt: at("14:00") },
            current: { calledAt: at("13:05") },
        })!;
        expect(eta.expectedAt.toISOString()).toBe(at("14:07").toISOString());
    });

    it("doctor overdue from break: keeps pushing the estimate instead of saying 'resuming now'", () => {
        const eta = estimateEta({
            now: at("14:20"),
            patientsAhead: 0,
            serviceSec: min(10),
            session: { status: "PAUSED", plannedStartAt: at("10:00") },
            activeBreak: { plannedEndAt: at("14:00") },
        })!;
        expect(eta.expectedAt.toISOString()).toBe(at("14:25").toISOString()); // now + 5 min grace
        expect(eta.waitMin).toBe(5);
    });

    it("pushes estimates past a planned break that starts before them", () => {
        const eta = estimateEta({
            now: at("12:30"),
            patientsAhead: 6,
            serviceSec: min(10),
            session: open,
            upcomingBreaks: [{ startAt: at("13:00"), endAt: at("13:30") }],
        })!;
        expect(eta.expectedAt.toISOString()).toBe(at("14:00").toISOString()); // 12:30 + 60 + 30 lunch
        const before = estimateEta({
            now: at("12:30"),
            patientsAhead: 1,
            serviceSec: min(10),
            session: open,
            upcomingBreaks: [{ startAt: at("13:00"), endAt: at("13:30") }],
        })!;
        expect(before.expectedAt.toISOString()).toBe(at("12:40").toISOString()); // called before lunch: unaffected
    });

    it("closed session has no ETA", () => {
        expect(
            estimateEta({
                now: at("21:00"),
                patientsAhead: 0,
                serviceSec: 300,
                session: { status: "CLOSED", plannedStartAt: at("17:00") },
            }),
        ).toBeNull();
    });
});

describe("queue order (sortKey)", () => {
    it("tokens start 1000 apart", () => {
        expect(initialSortKey(15)).toBe(15000);
    });

    it("inserts between neighbours, signals when out of room", () => {
        expect(keyBetween(15000, 16000)).toBe(15500);
        expect(keyBetween(null, 15000)).toBe(14000);
        expect(keyBetween(15000, null)).toBe(16000);
        expect(keyBetween(15000, 15001)).toBeNull();
    });

    it("urgent patient goes to the front of the waiting line", () => {
        expect(urgentSortKey([16000, 17000])).toBe(15000);
    });

    it("skipped patient goes back 3 places (or to the end if fewer wait)", () => {
        expect(skipSortKey([16000, 17000, 18000, 19000])).toBe(18500);
        expect(skipSortKey([16000])).toBe(17000);
        expect(skipSortKey([])).toBe(QUEUE_POLICY.sortKeyStep);
    });

    it("renumbers evenly", () => {
        expect(renumberSortKeys(3)).toEqual([1000, 2000, 3000]);
    });
});

describe("doctor statistics", () => {
    it("median and percentiles", () => {
        expect(median([300, 600, 450])).toBe(450);
        expect(percentile([100, 200, 300, 400], 0.75)).toBe(325);
        expect(median([])).toBeNull();
    });

    it("summarises history, dropping double-taps and early starts", () => {
        const s = computeDoctorStats({
            serviceSamplesSec: [10, 420, 480, 600],
            called: 50,
            noShows: 4,
            startDelaysSec: [900, -300, 600],
        });
        expect(s).toEqual({
            medianServiceSec: 480,
            p75ServiceSec: 540,
            noShowRate: 0.08,
            avgStartDelaySec: 500,
            sampleSize: 3,
        });
    });
});
