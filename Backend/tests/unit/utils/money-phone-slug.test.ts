import { describe, expect, it } from "vitest";
import {
    MAX_SINGLE_AMOUNT_PAISE,
    applyBps,
    computeGst,
    formatINR,
    fromBigIntPaise,
    gstStateCode,
    isSingleAmount,
    monthlyEquivalent,
    paiseToRupees,
    rupeesToPaise,
    sumPaise,
} from "../../../src/utils/money.js";
import { formatIndianMobile, maskPhone, normalizeIndianMobile } from "../../../src/utils/phone.js";
import { isValidSlug, slugify, uniqueSlug } from "../../../src/utils/slug.js";

describe("money (integer paise)", () => {
    it("converts rupees without float errors", () => {
        expect(rupeesToPaise("500")).toBe(50000);
        expect(rupeesToPaise("500.5")).toBe(50050);
        expect(rupeesToPaise(0.29)).toBe(29);
        expect(() => rupeesToPaise("10.999")).toThrow();
        expect(() => rupeesToPaise("-5")).toThrow();
        expect(paiseToRupees(106200)).toBe(1062);
    });

    it("formats in Indian style, always 2 decimals when there are paise", () => {
        expect(formatINR(106200)).toBe("₹1,062");
        expect(formatINR(2900000)).toBe("₹29,000");
        expect(formatINR(10000000)).toBe("₹1,00,000");
        expect(formatINR(10650)).toBe("₹106.50");
        expect(formatINR(5)).toBe("₹0.05");
    });

    it("recognises a state by name, short form, GST code or GSTIN", () => {
        for (const v of ["Maharashtra", "  maharashtra ", "MH", "27", "27ABCDE1234F1Z5"])
            expect(gstStateCode(v)).toBe("27");
        expect(gstStateCode("Jammu & Kashmir")).toBe("01");
        expect(gstStateCode("Narnia")).toBeNull();
        expect(gstStateCode("99")).toBeNull();
    });

    it("GST: name vs code vs GSTIN of the same state is still intra-state; unknown buyer → IGST", () => {
        expect(
            computeGst(90000, { supplierState: "Maharashtra", buyerState: "27ABCDE1234F1Z5" })
                .taxBreakup,
        ).toEqual({ cgst: 8100, sgst: 8100 });
        expect(
            computeGst(90000, { supplierState: "MH", buyerState: "Maharashtra" }).taxBreakup,
        ).toEqual({ cgst: 8100, sgst: 8100 });
        expect(
            computeGst(90000, { supplierState: "Maharashtra", buyerState: null }).taxBreakup,
        ).toEqual({ igst: 16200 });
        expect(() => computeGst(90000, { supplierState: "Narnia" })).toThrow();
    });

    it("GST: same state → CGST+SGST, other state → IGST, halves always add up", () => {
        const same = computeGst(90000, { supplierState: "Maharashtra", buyerState: "maharashtra" });
        expect(same).toMatchObject({
            gstPaise: 16200,
            totalPaise: 106200,
            taxBreakup: { cgst: 8100, sgst: 8100 },
        });

        const other = computeGst(90000, { supplierState: "Maharashtra", buyerState: "Karnataka" });
        expect(other.taxBreakup).toEqual({ igst: 16200 });

        const odd = computeGst(50005, { supplierState: "MH", buyerState: "MH" }); // gst 9001 paise
        const b = odd.taxBreakup as { cgst: number; sgst: number };
        expect(b.cgst + b.sgst).toBe(odd.gstPaise);
    });

    it("GST multiplication cannot overflow, even for huge amounts", () => {
        const huge = 9_000_000_000_000; // ₹900 crore: amount × 10000 would pass 2^53 in plain numbers
        expect(applyBps(huge, 10_000)).toBe(huge);
        expect(applyBps(huge, 1800)).toBe(1_620_000_000_000);
        expect(applyBps(25, 1800)).toBe(5); // 4.5 rounds half up
    });

    it("totals are exact and fail loudly instead of silently wrapping", () => {
        expect(sumPaise([90000, 90000, 2_000_000_000n])).toBe(2_000_180_000);
        expect(sumPaise([])).toBe(0);
        expect(() => sumPaise([Number.MAX_SAFE_INTEGER, 1])).toThrow(/outside the exact range/);
        expect(() => sumPaise([1.5])).toThrow();
    });

    it("converts BIGINT totals from the database to JSON-safe numbers", () => {
        expect(fromBigIntPaise(4_720_000_000n)).toBe(4_720_000_000); // ₹4.72 crore: above INT's limit
        expect(fromBigIntPaise(null)).toBeNull();
        expect(() => fromBigIntPaise(-1n)).toThrow();
        expect(() => JSON.stringify({ v: 1n })).toThrow(); // why the conversion exists
    });

    it("single amounts are capped at ₹10 lakh", () => {
        expect(isSingleAmount(50000)).toBe(true);
        expect(isSingleAmount(MAX_SINGLE_AMOUNT_PAISE)).toBe(true);
        expect(isSingleAmount(MAX_SINGLE_AMOUNT_PAISE + 1)).toBe(false);
        expect(() => rupeesToPaise("12345678901234")).toThrow(/too large/);
    });

    it("basis points and MRR equivalents", () => {
        expect(applyBps(90000, 1800)).toBe(16200);
        expect(monthlyEquivalent(900000, "YEARLY")).toBe(75000);
        expect(monthlyEquivalent(90000, "MONTHLY")).toBe(90000);
    });
});

describe("Indian mobile numbers", () => {
    it.each([
        ["9876543210", "+919876543210"],
        ["98765 43210", "+919876543210"],
        ["09876543210", "+919876543210"],
        ["919876543210", "+919876543210"],
        ["+91 98765-43210", "+919876543210"],
        ["(+91) 98765 43210", "+919876543210"],
        ["0091 98765 43210", "+919876543210"],
        ["+91 098765 43210", "+919876543210"],
    ])("normalises %s", (input, expected) => {
        expect(normalizeIndianMobile(input)).toBe(expected);
    });

    it.each(["5876543210", "987654321", "+14155550123", "98765abc10", "", "+91 12345 67890"])(
        "rejects %s",
        (input) => {
            expect(normalizeIndianMobile(input)).toBeNull();
        },
    );

    it("masks and formats", () => {
        expect(maskPhone("+919876543210")).toBe("+91 98XXXXX210");
        expect(formatIndianMobile("+919876543210")).toBe("+91 98765 43210");
    });
});

describe("slugs", () => {
    it("slugifies clinic names", () => {
        expect(slugify("Mehta Skin Clinic")).toBe("mehta-skin-clinic");
        expect(slugify("Dr. Mehta's Skin & Hair Clinic!")).toBe("dr-mehtas-skin-and-hair-clinic");
        expect(slugify("  Café  Clínica  ")).toBe("cafe-clinica");
    });

    it("rejects reserved and malformed slugs", () => {
        expect(isValidSlug("admin")).toBe(false);
        expect(isValidSlug("mehta--skin")).toBe(false);
        expect(isValidSlug("mehta-skin-clinic")).toBe(true);
    });

    it("finds the next free slug", async () => {
        const taken = new Set(["mehta-skin-clinic", "mehta-skin-clinic-2"]);
        expect(await uniqueSlug("Mehta Skin Clinic", async (s) => taken.has(s))).toBe(
            "mehta-skin-clinic-3",
        );
        expect(await uniqueSlug("Admin", async () => false)).toBe("clinic-admin");
    });
});
