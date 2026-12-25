import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../../../src/utils/secretBox.js";
import {
    cleanAccountNumber,
    isValidAccountNumber,
    isValidIfsc,
    isValidUpiId,
    maskAccountNumber,
} from "../../../src/modules/organizations/payout.rules.js";

describe("secretBox (AES-256-GCM)", () => {
    const key = Buffer.alloc(32, 7).toString("base64");

    it("round-trips, and the same value encrypts differently each time", () => {
        const a = encryptSecret("123456789012", key);
        const b = encryptSecret("123456789012", key);
        expect(a).not.toBe(b);
        expect(a).toMatch(/^v1\./);
        expect(a).not.toContain("123456789012");
        expect(decryptSecret(a, key)).toBe("123456789012");
    });

    it("refuses tampered data and the wrong key", () => {
        const box = encryptSecret("123456789012", key);
        const parts = box.split(".");
        parts[3] = Buffer.from("999999999999").toString("base64url");
        expect(() => decryptSecret(parts.join("."), key)).toThrow();
        expect(() => decryptSecret(box, Buffer.alloc(32, 8).toString("base64"))).toThrow();
        expect(() => encryptSecret("x", Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    });
});

describe("payout details", () => {
    it.each(["drmehta@okicici", "9876543210@ybl", "mehta.skin-clinic@oksbi", "a1@paytm"])(
        "accepts UPI ID %s",
        (v) => {
            expect(isValidUpiId(v)).toBe(true);
        },
    );
    it.each(["drmehta", "@okicici", "dr mehta@okicici", "drmehta@", "dr@1bank"])(
        "rejects UPI ID %s",
        (v) => {
            expect(isValidUpiId(v)).toBe(false);
        },
    );

    it("IFSC: 4 letters, a zero, 6 letters/digits", () => {
        expect(isValidIfsc("HDFC0001234")).toBe(true);
        expect(isValidIfsc("SBIN0OPQ123")).toBe(true);
        expect(isValidIfsc("HDFC1001234")).toBe(false); // 5th must be 0
        expect(isValidIfsc("hdfc0001234")).toBe(false); // uppercased by validation first
        expect(isValidIfsc("HDFC000123")).toBe(false);
    });

    it("account numbers: 9–18 digits, spaces and dashes from passbooks removed", () => {
        expect(cleanAccountNumber("1234 5678-9012")).toBe("123456789012");
        expect(isValidAccountNumber("123456789012")).toBe(true);
        expect(isValidAccountNumber("12345678")).toBe(false);
        expect(isValidAccountNumber("1234567890123456789")).toBe(false);
        expect(isValidAccountNumber("12345678901A")).toBe(false);
    });

    it("only the last 4 digits are ever shown", () => {
        expect(maskAccountNumber("9012")).toBe("••••9012");
        expect(maskAccountNumber(null)).toBeNull();
    });
});
