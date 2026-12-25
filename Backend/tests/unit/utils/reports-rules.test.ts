import { describe, expect, it } from "vitest";
import {
    csvCell,
    csvRow,
    fillSeries,
    percent,
    percentChange,
    previousRange,
    resolveRange,
} from "../../../src/modules/reports/reports.rules.js";

const w = { today: "2026-12-26", earliest: "2026-11-27", days: 30 }; // a 30-day history window

describe("report date ranges", () => {
    it("default: the last 30 days up to today", () => {
        expect(resolveRange({}, w)).toEqual({
            from: "2026-11-27",
            to: "2026-12-26",
            days: 30,
            clipped: false,
            historyDays: 30,
        });
    });

    it("asking for more than the owner's window is clipped, and says so", () => {
        expect(resolveRange({ from: "2026-10-01", to: "2026-12-10" }, w)).toMatchObject({
            from: "2026-11-27",
            to: "2026-12-10",
            clipped: true,
        });
    });

    it("no future days; from after to is an error", () => {
        expect(resolveRange({ from: "2026-12-20", to: "2027-01-05" }, w).to).toBe("2026-12-26");
        expect(() => resolveRange({ from: "2026-12-10", to: "2026-12-01" }, w)).toThrow(
            /on or before/,
        );
    });

    it("previous period: same length just before, only inside the window", () => {
        expect(
            previousRange({ from: "2026-12-20", to: "2026-12-26", days: 7 }, w.earliest),
        ).toEqual({
            from: "2026-12-13",
            to: "2026-12-19",
            days: 7,
        });
        expect(
            previousRange({ from: "2026-11-27", to: "2026-12-26", days: 30 }, w.earliest),
        ).toBeNull();
    });
});

describe("series and percentages", () => {
    it("fills days with no activity with zeros", () => {
        const rows = new Map([["2026-12-25", { tokens: 4 }]]);
        expect(fillSeries({ from: "2026-12-24", to: "2026-12-26" }, rows, { tokens: 0 })).toEqual([
            { date: "2026-12-24", tokens: 0 },
            { date: "2026-12-25", tokens: 4 },
            { date: "2026-12-26", tokens: 0 },
        ]);
    });

    it("percent change and share", () => {
        expect(percentChange(150, 100)).toBe(50);
        expect(percentChange(80, 100)).toBe(-20);
        expect(percentChange(5, 0)).toBeNull(); // from nothing: no meaningful %
        expect(percentChange(0, 0)).toBe(0);
        expect(percentChange(5, null)).toBeNull();
        expect(percent(1, 3)).toBe(33.3);
        expect(percent(1, 0)).toBe(0);
    });
});

describe("CSV export cells", () => {
    it("quotes commas, quotes and new lines", () => {
        expect(csvRow(["Rahul, Sr.", 'Say "hi"', "line\nbreak", null, 12])).toBe(
            '"Rahul, Sr.","Say ""hi""","line\nbreak",,12',
        );
    });

    it("neutralises spreadsheet formulas typed as a patient name", () => {
        expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
        expect(csvCell("+919876543210")).toBe("'+919876543210");
        expect(csvCell("-5")).toBe("'-5");
    });
});
