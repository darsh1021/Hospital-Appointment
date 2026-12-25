import { describe, expect, it } from "vitest";
import {
    type ScheduleRow,
    plannedShifts,
    resolveCap,
    resolveFee,
    sessionPhase,
} from "../../../src/modules/sessions/sessions.rules.js";

const row = (o: Partial<ScheduleRow>): ScheduleRow => ({
    id: "s",
    weekday: 2,
    startMinute: 600,
    endMinute: 780,
    label: null,
    maxTokens: null,
    feePaiseOverride: null,
    effectiveFrom: null,
    effectiveTo: null,
    ...o,
});

// 2026-12-22 is a Tuesday (weekday 2)
const TUE = "2026-12-22";

describe("planned shifts for a date", () => {
    const week = [
        row({
            id: "tue-eve",
            startMinute: 1020,
            endMinute: 1260,
            label: "Evening",
            maxTokens: 40,
            feePaiseOverride: 70000,
        }),
        row({ id: "tue-am", label: "Morning" }),
        row({ id: "wed-am", weekday: 3 }),
    ];

    it("takes that weekday's shifts, in time order, with their cap and fee", () => {
        expect(plannedShifts(TUE, week, null)).toEqual([
            {
                scheduleId: "tue-am",
                startMinute: 600,
                endMinute: 780,
                label: "Morning",
                shiftMaxTokens: null,
                feePaiseOverride: null,
            },
            {
                scheduleId: "tue-eve",
                startMinute: 1020,
                endMinute: 1260,
                label: "Evening",
                shiftMaxTokens: 40,
                feePaiseOverride: 70000,
            },
        ]);
    });

    it("a leave day has no shifts", () => {
        expect(
            plannedShifts(TUE, week, { type: "CLOSED", startMinute: null, endMinute: null }),
        ).toEqual([]);
    });

    it("custom hours replace the normal shifts for that day", () => {
        expect(
            plannedShifts(TUE, week, { type: "CUSTOM_HOURS", startMinute: 660, endMinute: 750 }),
        ).toEqual([
            {
                scheduleId: null,
                startMinute: 660,
                endMinute: 750,
                label: "Custom hours",
                shiftMaxTokens: null,
                feePaiseOverride: null,
            },
        ]);
    });

    it("respects a schedule's effective dates", () => {
        const dated = [
            row({ id: "old", effectiveTo: new Date("2026-12-15T00:00:00Z") }),
            row({
                id: "new",
                startMinute: 900,
                endMinute: 960,
                effectiveFrom: new Date("2026-12-22T00:00:00Z"),
            }),
        ];
        expect(plannedShifts(TUE, dated, null).map((s) => s.scheduleId)).toEqual(["new"]);
    });
});

describe("caps, fees and phases", () => {
    it("cap: shift → doctor → clinic default → none", () => {
        expect(resolveCap(40, 400, 500)).toBe(40);
        expect(resolveCap(null, 400, 500)).toBe(400);
        expect(resolveCap(null, null, 500)).toBe(500);
        expect(resolveCap(null, null, null)).toBeNull();
    });

    it("fee: the shift's own fee, else the doctor's", () => {
        expect(resolveFee(70000, 50000)).toBe(70000);
        expect(resolveFee(null, 50000)).toBe(50000);
    });

    it("phase follows the clinic's clock", () => {
        const ist = (hhmm: string) => new Date(`${TUE}T${hhmm}:00+05:30`);
        expect(sessionPhase(ist("09:30"), "Asia/Kolkata", TUE, 600, 780, false)).toBe("UPCOMING");
        expect(sessionPhase(ist("11:00"), "Asia/Kolkata", TUE, 600, 780, false)).toBe("RUNNING");
        expect(sessionPhase(ist("13:00"), "Asia/Kolkata", TUE, 600, 780, false)).toBe("ENDED");
        expect(sessionPhase(ist("11:00"), "Asia/Kolkata", TUE, 600, 780, true)).toBe("ENDED"); // closed early
    });
});
