import { describe, expect, it } from "vitest";
import { shiftProblems, shiftView, toShifts } from "../../../src/utils/shifts.js";
import {
    checkAnswers,
    cleanOptions,
    isValidKey,
    keyFromLabel,
    type FieldDef,
} from "../../../src/modules/form-fields/form-fields.rules.js";

describe("weekly shifts", () => {
    it("accepts a normal week with morning and evening shifts", () => {
        expect(
            shiftProblems([
                { weekday: 1, start: "10:00", end: "13:00" },
                { weekday: 1, start: "17:00", end: "21:00" },
                { weekday: 2, start: "10:00", end: "13:00" },
            ]),
        ).toEqual({});
    });

    it("reports every bad row by position", () => {
        const p = shiftProblems([
            { weekday: 1, start: "10:00", end: "13:00" },
            { weekday: 1, start: "12:30", end: "15:00" }, // overlaps the first
            { weekday: 7, start: "10:00", end: "11:00" }, // no weekday 7
            { weekday: 2, start: "14:00", end: "13:00" }, // ends before it starts
            { weekday: 3, start: "10:00", end: "10:10" }, // too short
            { weekday: 4, start: "9am", end: "1pm" }, // not HH:MM
        ]);
        expect(p[1]).toMatch(/Overlaps Monday 10:00–13:00/);
        expect(p[2]).toMatch(/weekday/);
        expect(p[3]).toMatch(/must be after start/);
        expect(p[4]).toMatch(/at least 15 minutes/);
        expect(p[5]).toMatch(/09:30/);
        expect(p[0]).toBeUndefined();
    });

    it("touching shifts are fine (13:00 end, 13:00 start); midnight end is allowed", () => {
        expect(
            shiftProblems([
                { weekday: 5, start: "10:00", end: "13:00" },
                { weekday: 5, start: "13:00", end: "14:00" },
                { weekday: 6, start: "20:00", end: "24:00" },
            ]),
        ).toEqual({});
    });

    it("max 4 shifts a day", () => {
        const day = ["08:00", "10:00", "12:00", "14:00", "16:00"].map((start, i) => ({
            weekday: 0,
            start,
            end: ["09:00", "11:00", "13:00", "15:00", "17:00"][i],
        }));
        expect(shiftProblems(day)[4]).toMatch(/At most 4 shifts on Sunday/);
    });

    it("converts to minutes, sorted, and back to a readable view", () => {
        const s = toShifts([
            { weekday: 2, start: "17:00", end: "21:00", label: "Evening" },
            { weekday: 1, start: "10:00", end: "13:00", label: "Morning" },
        ]);
        expect(s).toEqual([
            { weekday: 1, startMinute: 600, endMinute: 780, label: "Morning" },
            { weekday: 2, startMinute: 1020, endMinute: 1260, label: "Evening" },
        ]);
        expect(shiftView(s[0])).toEqual({
            weekday: 1,
            day: "Monday",
            start: "10:00",
            end: "13:00",
            label: "Morning",
        });
    });
});

describe("custom form fields", () => {
    it("derives stable keys from labels and blocks the built-in ones", () => {
        expect(keyFromLabel("Blood group")).toBe("blood_group");
        expect(keyFromLabel("Referred by (doctor)")).toBe("referred_by_doctor");
        expect(keyFromLabel("2nd contact")).toBe("field_2nd_contact");
        expect(isValidKey("blood_group")).toBe(true);
        expect(isValidKey("phone")).toBe(false);
        expect(isValidKey("Blood Group")).toBe(false);
    });

    it("cleans options: trims, drops blanks and case-insensitive duplicates", () => {
        expect(cleanOptions([" A+ ", "B+", "a+", "", "O-"])).toEqual(["A+", "B+", "O-"]);
    });

    const fields: FieldDef[] = [
        { key: "address", label: "Address", type: "TEXTAREA", required: true, options: null },
        { key: "age_years", label: "Age", type: "NUMBER", required: false, options: null },
        {
            key: "blood_group",
            label: "Blood group",
            type: "SELECT",
            required: false,
            options: ["A+", "B+", "O+"],
        },
        {
            key: "allergies",
            label: "Allergies",
            type: "MULTI_SELECT",
            required: false,
            options: ["Dust", "Pollen", "Penicillin"],
        },
        {
            key: "first_visit",
            label: "First visit",
            type: "BOOLEAN",
            required: false,
            options: null,
        },
        { key: "last_visit", label: "Last visit", type: "DATE", required: false, options: null },
    ];

    it("accepts valid answers, trims text and drops unknown keys", () => {
        const r = checkAnswers(fields, {
            address: "  12 MG Road, Pune ",
            age_years: "32",
            blood_group: "B+",
            allergies: ["Dust", "Dust", "Pollen"],
            first_visit: true,
            last_visit: "2026-11-02",
            hacker: "<script>",
        });
        expect(r.problems).toEqual({});
        expect(r.value).toEqual({
            address: "12 MG Road, Pune",
            age_years: 32,
            blood_group: "B+",
            allergies: ["Dust", "Pollen"],
            first_visit: true,
            last_visit: "2026-11-02",
        });
    });

    it("reports a readable problem for each bad answer", () => {
        const r = checkAnswers(fields, {
            address: "   ",
            age_years: "thirty",
            blood_group: "AB-",
            allergies: ["Cats"],
            first_visit: "yes",
            last_visit: "02-11-2026",
        });
        expect(r.problems).toEqual({
            address: "Address is required",
            age_years: "Age must be a number",
            blood_group: "Blood group must be one of: A+, B+, O+",
            allergies: "Allergies: choose from Dust, Pollen, Penicillin",
            first_visit: "First visit must be yes or no",
            last_visit: "Last visit must be a date (YYYY-MM-DD)",
        });
    });
});
