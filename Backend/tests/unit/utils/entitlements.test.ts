import { describe, expect, it } from "vitest";
import {
    computeEntitlements,
    overrideLimits,
    type PlanLike,
    withinLimit,
} from "../../../src/modules/entitlements/entitlements.rules.js";

const now = new Date("2026-12-25T10:00:00Z");
const starter: PlanLike = {
    code: "starter",
    name: "Starter",
    featureKeys: ["SMS_ALERTS", "CUSTOM_FORM_FIELDS"],
    maxClinics: 1,
    maxStaff: 5,
    maxDoctors: 2,
    maxTokensPerDayPerClinic: 100,
    maxAdvanceBookingDays: 0,
};
const ALL = ["SMS_ALERTS", "CUSTOM_FORM_FIELDS", "ONLINE_PAYMENTS", "TV_DISPLAY"];

describe("entitlements", () => {
    it("plan limits and features as configured", () => {
        const e = computeEntitlements({
            plan: starter,
            override: null,
            activeFeatureKeys: ALL,
            now,
        });
        expect(e.plan).toEqual({ code: "starter", name: "Starter" });
        expect(e.limits).toEqual({
            maxClinics: 1,
            maxStaff: 5,
            maxDoctors: 2,
            maxTokensPerDayPerClinic: 100,
            maxAdvanceBookingDays: 0,
        });
        expect(e.features).toEqual(["CUSTOM_FORM_FIELDS", "SMS_ALERTS"]);
        expect(e.override).toBeNull();
    });

    it("a customer deal raises / removes limits and adds / takes away features", () => {
        const e = computeEntitlements({
            plan: starter,
            override: {
                limits: { maxStaff: 10, maxTokensPerDayPerClinic: null },
                addFeatureKeys: ["ONLINE_PAYMENTS"],
                removeFeatureKeys: ["SMS_ALERTS"],
                reason: "Launch offer",
                expiresAt: new Date("2027-03-31T00:00:00Z"),
            },
            activeFeatureKeys: ALL,
            now,
        });
        expect(e.limits).toEqual({
            maxClinics: 1,
            maxStaff: 10,
            maxDoctors: 2,
            maxTokensPerDayPerClinic: null,
            maxAdvanceBookingDays: 0,
        });
        expect(e.features).toEqual(["CUSTOM_FORM_FIELDS", "ONLINE_PAYMENTS"]);
        expect(e.override).toMatchObject({ reason: "Launch offer" });
    });

    it("an expired deal no longer applies", () => {
        const e = computeEntitlements({
            plan: starter,
            override: {
                limits: { maxStaff: 50 },
                addFeatureKeys: ["TV_DISPLAY"],
                removeFeatureKeys: [],
                reason: "Old",
                expiresAt: new Date("2026-12-01T00:00:00Z"),
            },
            activeFeatureKeys: ALL,
            now,
        });
        expect(e.limits.maxStaff).toBe(5);
        expect(e.features).not.toContain("TV_DISPLAY");
        expect(e.override).toBeNull();
    });

    it("a feature switched off in the catalogue is off for everyone (kill switch)", () => {
        const e = computeEntitlements({
            plan: starter,
            override: {
                limits: {},
                addFeatureKeys: ["TV_DISPLAY"],
                removeFeatureKeys: [],
                reason: "x",
                expiresAt: null,
            },
            activeFeatureKeys: ["SMS_ALERTS"],
            now,
        });
        expect(e.features).toEqual(["SMS_ALERTS"]);
    });

    it("no plan: nothing allowed", () => {
        const e = computeEntitlements({ plan: null, override: null, activeFeatureKeys: ALL, now });
        expect(e.limits).toEqual({
            maxClinics: 0,
            maxStaff: 0,
            maxDoctors: 0,
            maxTokensPerDayPerClinic: 0,
            maxAdvanceBookingDays: 0,
        });
        expect(e.features).toEqual([]);
    });

    it("ignores junk in stored override limits", () => {
        expect(
            overrideLimits({
                maxStaff: 7,
                maxClinics: -1,
                maxDoctors: "9",
                unknown: 3,
                maxTokensPerDayPerClinic: null,
            }),
        ).toEqual({
            maxStaff: 7,
            maxTokensPerDayPerClinic: null,
        });
        expect(overrideLimits(null)).toEqual({});
    });

    it("limit arithmetic: null is unlimited", () => {
        expect(withinLimit(5, 4)).toBe(true);
        expect(withinLimit(5, 5)).toBe(false);
        expect(withinLimit(null, 10_000)).toBe(true);
        expect(withinLimit(0, 0)).toBe(false);
    });
});

describe("advance booking days", () => {
    it("the owner's setting, never more than the plan allows", async () => {
        const { effectiveAdvanceDays } =
            await import("../../../src/modules/entitlements/entitlements.rules.js");
        expect(effectiveAdvanceDays(7, null)).toBe(7); // plan: no limit
        expect(effectiveAdvanceDays(7, 3)).toBe(3); // plan downgraded below the setting
        expect(effectiveAdvanceDays(2, 3)).toBe(2);
        expect(effectiveAdvanceDays(5, 0)).toBe(0); // plan: same day only
    });
});
