import { describe, expect, it } from "vitest";
import {
    addDays,
    bookableDates,
    bookingWindow,
    diffDays,
    fromDbDate,
    hhmmToMinutes,
    isLocalDate,
    isValidTimezone,
    localDate,
    localMinuteOfDay,
    localMonthStart,
    localWeekday,
    minutesToHHMM,
    toDbDate,
    tzOffsetMinutes,
    weekdayOf,
    zonedTimeToUtc,
} from "../../../src/utils/time.js";

const IST = "Asia/Kolkata";

describe("clinic-local dates (server may run in UTC)", () => {
    it("uses the clinic's calendar day, not UTC's", () => {
        // 22 Dec 2026 23:30 IST = 18:00 UTC same day; 23 Dec 00:30 IST = 22 Dec 19:00 UTC
        expect(localDate(new Date("2026-12-22T18:00:00Z"), IST)).toBe("2026-12-22");
        expect(localDate(new Date("2026-12-22T19:00:00Z"), IST)).toBe("2026-12-23");
    });

    it("minute of day and weekday are local", () => {
        const t = new Date("2026-12-22T05:05:00Z"); // 10:35 IST, Tuesday
        expect(localMinuteOfDay(t, IST)).toBe(635);
        expect(localWeekday(t, IST)).toBe(2);
        expect(weekdayOf("2026-12-22")).toBe(2);
    });

    it("IST offset is +330 minutes", () => {
        expect(tzOffsetMinutes(new Date("2026-06-01T00:00:00Z"), IST)).toBe(330);
    });

    it("converts local wall-clock time to a UTC instant", () => {
        expect(zonedTimeToUtc("2026-12-22", 600, IST).toISOString()).toBe(
            "2026-12-22T04:30:00.000Z",
        );
        expect(zonedTimeToUtc("2026-12-22", 0, IST).toISOString()).toBe("2026-12-21T18:30:00.000Z"); // local midnight
    });

    it("handles DST zones (New York spring-forward day)", () => {
        // 2026-03-08: clocks jump 02:00 → 03:00 EST→EDT. 10:00 local = 14:00 UTC (EDT, −4h)
        expect(zonedTimeToUtc("2026-03-08", 600, "America/New_York").toISOString()).toBe(
            "2026-03-08T14:00:00.000Z",
        );
        expect(zonedTimeToUtc("2026-03-07", 600, "America/New_York").toISOString()).toBe(
            "2026-03-07T15:00:00.000Z",
        );
    });

    it("date arithmetic crosses months and leap days", () => {
        expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
        expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
        expect(diffDays("2026-12-22", "2027-01-05")).toBe(14);
    });

    it("@db.Date round-trip keeps the same calendar date", () => {
        expect(toDbDate("2026-12-22").toISOString()).toBe("2026-12-22T00:00:00.000Z");
        expect(fromDbDate(toDbDate("2026-12-22"))).toBe("2026-12-22");
    });

    it("validates dates, times and timezones", () => {
        expect(isLocalDate("2026-02-30")).toBe(false);
        expect(isLocalDate("2026-12-22")).toBe(true);
        expect(isValidTimezone("Asia/Kolkata")).toBe(true);
        expect(isValidTimezone("Mars/Base")).toBe(false);
        expect(minutesToHHMM(600)).toBe("10:00");
        expect(minutesToHHMM(1260)).toBe("21:00");
        expect(hhmmToMinutes("09:30")).toBe(570);
        expect(() => hhmmToMinutes("25:00")).toThrow();
        expect(localMonthStart(new Date("2026-12-22T10:00:00Z"), IST)).toBe("2026-12-01");
    });
});

describe("booking window (opens at midnight, same day by default)", () => {
    const base = { tz: IST, bookingOpensMinute: 0, advanceBookingDays: 0 };

    it("is open for today right after local midnight", () => {
        const now = new Date("2026-12-21T18:31:00Z"); // 00:01 IST on the 22nd
        expect(bookingWindow({ ...base, now, sessionDate: "2026-12-22" })).toMatchObject({
            open: true,
        });
    });

    it("is NOT open for tomorrow at 11:59 PM (same-day only)", () => {
        const now = new Date("2026-12-22T18:29:00Z"); // 23:59 IST on the 22nd
        expect(bookingWindow({ ...base, now, sessionDate: "2026-12-23" })).toMatchObject({
            open: false,
            reason: "TOO_FAR_AHEAD",
        });
    });

    it("rejects past dates", () => {
        const now = new Date("2026-12-22T05:00:00Z");
        expect(bookingWindow({ ...base, now, sessionDate: "2026-12-21" })).toMatchObject({
            open: false,
            reason: "PAST_DATE",
        });
    });

    it("respects a later opening time (e.g. 06:00) and reports when it opens", () => {
        const now = new Date("2026-12-21T23:00:00Z"); // 04:30 IST on the 22nd
        const r = bookingWindow({
            ...base,
            bookingOpensMinute: 360,
            now,
            sessionDate: "2026-12-22",
        });
        expect(r).toMatchObject({ open: false, reason: "NOT_OPEN_YET" });
        expect(r.opensAt.toISOString()).toBe("2026-12-22T00:30:00.000Z"); // 06:00 IST
    });

    it("rejects impossible clinic settings instead of silently misbehaving", () => {
        const now = new Date("2026-12-22T05:00:00Z");
        expect(() =>
            bookingWindow({ ...base, bookingOpensMinute: 2000, now, sessionDate: "2026-12-22" }),
        ).toThrow();
        expect(() =>
            bookingWindow({ ...base, advanceBookingDays: -1, now, sessionDate: "2026-12-22" }),
        ).toThrow();
    });

    it("allows advance booking when the clinic enables it", () => {
        const now = new Date("2026-12-22T05:00:00Z");
        expect(
            bookingWindow({ ...base, advanceBookingDays: 2, now, sessionDate: "2026-12-24" }),
        ).toMatchObject({ open: true });
        expect(bookingableOk(now, 2)).toEqual(["2026-12-22", "2026-12-23", "2026-12-24"]);
    });
});

const bookingableOk = (now: Date, days: number) => bookableDates(now, IST, days);
