import { describe, expect, it } from "vitest";
import { weekSummary } from "../../../src/modules/clinics/poster.service.js";
import { ageOf } from "../../../src/modules/patients/patients.service.js";

describe("poster: a doctor's week in one line per set of hours", () => {
    it("groups days with the same hours and shortens runs", () => {
        const shifts = [
            ...[1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, startMinute: 600, endMinute: 780 })),
            ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 1020, endMinute: 1260 })),
            { weekday: 0, startMinute: 600, endMinute: 720 },
        ];
        expect(weekSummary(shifts)).toEqual([
            "Mon–Sat 10:00–13:00",
            "Mon–Fri 17:00–21:00",
            "Sun 10:00–12:00",
        ]);
    });

    it("two days don't become a range", () => {
        expect(
            weekSummary([
                { weekday: 2, startMinute: 600, endMinute: 660 },
                { weekday: 4, startMinute: 600, endMinute: 660 },
                { weekday: 5, startMinute: 600, endMinute: 660 },
            ]),
        ).toEqual(["Tue, Thu, Fri 10:00–11:00"]);
    });
});

describe("patient age", () => {
    const now = new Date("2026-12-27T10:00:00Z");
    it("from a date of birth (birthday passed or not)", () => {
        expect(ageOf({ dob: new Date("1980-03-01T00:00:00Z"), birthYear: 1980 }, now)).toBe(46);
        expect(ageOf({ dob: new Date("1980-12-30T00:00:00Z"), birthYear: 1980 }, now)).toBe(45);
    });
    it("from the age given at the desk (year of birth); none given = null", () => {
        expect(ageOf({ dob: null, birthYear: 1981 }, now)).toBe(45);
        expect(ageOf({ dob: null, birthYear: null }, now)).toBeNull();
    });
});
