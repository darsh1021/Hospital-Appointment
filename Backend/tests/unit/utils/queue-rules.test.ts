import { describe, expect, it } from "vitest";
import {
    MAX_AUTO_SKIPS,
    consultSeconds,
    isCallable,
    nextToCall,
    ordinal,
    waitingLine,
} from "../../../src/modules/queue/queue.rules.js";

const t = (id: string, status: string, sortKey: number, skipCount = 0) =>
    ({ id, status, sortKey, skipCount }) as Parameters<typeof isCallable>[0];

describe("the waiting line", () => {
    const tokens = [
        t("done", "COMPLETED", 1000),
        t("in", "IN_CONSULTATION", 2000),
        t("booked", "BOOKED", 3000), // booked online, not at the clinic yet
        t("arrived", "ARRIVED", 4000),
        t("skipped-once", "SKIPPED", 3500, 1),
        t("skipped-twice", "SKIPPED", 3600, MAX_AUTO_SKIPS),
        t("cancelled", "CANCELLED", 5000),
    ];

    it("is BOOKED + ARRIVED + recently skipped patients, in queue order", () => {
        expect(waitingLine(tokens).map((x) => x.id)).toEqual(["booked", "skipped-once", "arrived"]);
    });

    it("Next calls the first patient who is actually at the clinic", () => {
        expect(nextToCall(tokens)?.id).toBe("skipped-once"); // "booked" isn't here yet
        expect(nextToCall(tokens, "skipped-once")?.id).toBe("arrived");
        expect(nextToCall([t("b", "BOOKED", 1)])).toBeNull();
    });

    it("someone skipped twice leaves the line until recalled", () => {
        expect(isCallable(t("x", "SKIPPED", 1, MAX_AUTO_SKIPS - 1))).toBe(true);
        expect(isCallable(t("x", "SKIPPED", 1, MAX_AUTO_SKIPS))).toBe(false);
    });
});

describe("consultation time", () => {
    const at = (hhmm: string) => new Date(`2026-12-26T${hhmm}:00+05:30`);

    it("called → finished", () => {
        expect(consultSeconds(at("10:00"), at("10:08"), [])).toBe(480);
    });

    it("a break during the consultation doesn't count", () => {
        expect(
            consultSeconds(at("10:00"), at("10:30"), [
                { startedAt: at("10:05"), endedAt: at("10:25") },
            ]),
        ).toBe(600);
    });

    it("breaks outside the consultation are ignored; an unfinished break counts up to now", () => {
        expect(
            consultSeconds(at("10:00"), at("10:10"), [
                { startedAt: at("09:00"), endedAt: at("09:30") },
            ]),
        ).toBe(600);
        expect(
            consultSeconds(at("10:00"), at("10:10"), [{ startedAt: at("10:05"), endedAt: null }]),
        ).toBe(300);
    });
});

describe("ordinals for patients", () => {
    it.each([
        [1, "1st"],
        [2, "2nd"],
        [3, "3rd"],
        [4, "4th"],
        [11, "11th"],
        [12, "12th"],
        [13, "13th"],
        [21, "21st"],
        [22, "22nd"],
        [101, "101st"],
        [111, "111th"],
    ])("%i → %s", (n, s) => {
        expect(ordinal(n)).toBe(s);
    });
});
