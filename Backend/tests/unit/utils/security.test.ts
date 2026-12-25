import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import {
    generateTemporaryPassword,
    MAX_PASSWORD_LENGTH,
    READABLE_ALPHABET,
    generatePublicCode,
    generateRefreshToken,
    hashPassword,
    needsRehash,
    passwordProblems,
    safeEqual,
    sha256Hex,
    verifyPassword,
} from "../../../src/utils/crypto.js";
import {
    OTP_POLICY,
    checkOtpRateLimit,
    generateOtp,
    hashOtp,
    verifyOtpHash,
} from "../../../src/utils/otp.js";
import { bearerToken, signAccessToken, verifyAccessToken } from "../../../src/utils/jwt.js";
import { AppError } from "../../../src/utils/errors.js";

describe("crypto", () => {
    it("public codes use only unambiguous characters", () => {
        for (let i = 0; i < 200; i++) {
            const code = generatePublicCode();
            expect(code).toHaveLength(6);
            for (const ch of code) expect(READABLE_ALPHABET).toContain(ch);
            expect(code).not.toMatch(/[01OIL]/);
        }
    });

    it("refresh tokens are long, random and stored only as a hash", () => {
        const a = generateRefreshToken(),
            b = generateRefreshToken();
        expect(a).not.toBe(b);
        expect(a.length).toBeGreaterThanOrEqual(43);
        expect(sha256Hex(a)).toMatch(/^[0-9a-f]{64}$/);
    });

    it("safeEqual compares in constant time and handles length mismatch", () => {
        expect(safeEqual("abc", "abc")).toBe(true);
        expect(safeEqual("abc", "abd")).toBe(false);
        expect(safeEqual("abc", "abcd")).toBe(false);
    });

    it("hashes passwords with argon2id and verifies them", async () => {
        const hash = await hashPassword("DevPassword@123");
        expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
        expect(await verifyPassword("DevPassword@123", hash)).toBe(true);
        expect(await verifyPassword("devpassword@123", hash)).toBe(false);
        expect(needsRehash(hash)).toBe(false);
    });

    it("still accepts legacy bcrypt hashes (seed / migrated users) and flags them for upgrade", async () => {
        const legacy = await bcrypt.hash("DevPassword@123", 4);
        expect(await verifyPassword("DevPassword@123", legacy)).toBe(true);
        expect(await verifyPassword("wrong", legacy)).toBe(false);
        expect(needsRehash(legacy)).toBe(true);
    });

    it("never throws on garbage hashes or huge inputs", async () => {
        expect(await verifyPassword("x", "not-a-hash")).toBe(false);
        expect(
            await verifyPassword("a".repeat(MAX_PASSWORD_LENGTH + 1), await hashPassword("a")),
        ).toBe(false);
    });

    it("hashing does not freeze the event loop (runs off the main thread)", async () => {
        // Count how often the server gets a turn to do other work while 3 hashes run. A hash that
        // blocked the main thread would leave (almost) no turns. Counting turns instead of
        // measuring milliseconds keeps this reliable on a busy machine.
        let turns = 0;
        let done = false;
        const turn = () => {
            turns++;
            if (!done) setImmediate(turn);
        };
        setImmediate(turn);
        await Promise.all([hashPassword("a"), hashPassword("b"), hashPassword("c")]);
        done = true;
        expect(turns).toBeGreaterThan(10);
    });

    it("temporary passwords are readable and always pass the password rules", () => {
        const seen = new Set<string>();
        for (let i = 0; i < 300; i++) {
            const p = generateTemporaryPassword();
            expect(p).toMatch(/^Temp-[A-Z2-9]{4}-[2-9]{4}[A-Z2-9]{2}$/);
            expect(passwordProblems(p)).toEqual([]);
            seen.add(p);
        }
        expect(seen.size).toBe(300);
    });

    it("lists every password problem at once", () => {
        expect(passwordProblems("abc")).toEqual([
            "at least 8 characters",
            "an uppercase letter",
            "a number",
            "a symbol",
        ]);
        expect(passwordProblems("DevPassword@123")).toEqual([]);
    });
});

describe("OTP", () => {
    const pepper = "pepper-for-tests-123";
    const phone = "+919876543210";

    it("generates 6 digits, keeping leading zeros", () => {
        for (let i = 0; i < 300; i++) expect(generateOtp()).toMatch(/^\d{6}$/);
    });

    it("hash is bound to phone, purpose and pepper", () => {
        const h = hashOtp("123456", phone, "BOOKING", pepper);
        expect(verifyOtpHash("123456", phone, "BOOKING", pepper, h)).toBe(true);
        expect(verifyOtpHash("123457", phone, "BOOKING", pepper, h)).toBe(false);
        expect(verifyOtpHash("123456", "+919876543211", "BOOKING", pepper, h)).toBe(false);
        expect(verifyOtpHash("123456", phone, "LOGIN", pepper, h)).toBe(false);
        expect(verifyOtpHash("123456", phone, "BOOKING", "other-pepper-xyz", h)).toBe(false);
        expect(h).not.toContain("123456");
    });

    describe("rate limits", () => {
        const now = new Date("2026-12-22T07:12:00Z");
        const ago = (sec: number) => new Date(now.getTime() - sec * 1000);

        it("allows a first request", () => {
            expect(checkOtpRateLimit({ now, recentForPhone: [], recentForIp: [] })).toEqual({
                allowed: true,
            });
        });

        it("enforces the 30s resend cooldown", () => {
            expect(checkOtpRateLimit({ now, recentForPhone: [ago(10)], recentForIp: [] })).toEqual({
                allowed: false,
                reason: "COOLDOWN",
                retryAfterSec: 20,
            });
        });

        it("max 3 per phone per 10 minutes, with the right wait", () => {
            const r = checkOtpRateLimit({
                now,
                recentForPhone: [ago(500), ago(300), ago(60)],
                recentForIp: [],
            });
            expect(r).toEqual({ allowed: false, reason: "PHONE_LIMIT", retryAfterSec: 100 }); // oldest (500s ago) ages out at 600s
            expect(
                checkOtpRateLimit({
                    now,
                    recentForPhone: [ago(700), ago(300), ago(60)],
                    recentForIp: [],
                }),
            ).toEqual({ allowed: true });
        });

        it("max 10 per IP per hour (someone cycling through phone numbers)", () => {
            const ipTimes = Array.from({ length: OTP_POLICY.perIp.max }, (_, k) =>
                ago(60 * (k + 1)),
            );
            expect(
                checkOtpRateLimit({ now, recentForPhone: [], recentForIp: ipTimes }),
            ).toMatchObject({ allowed: false, reason: "IP_LIMIT" });
        });
    });
});

describe("JWT audiences", () => {
    it("round-trips staff, patient and platform tokens", () => {
        for (const aud of ["staff", "patient", "platform"] as const) {
            const t = signAccessToken({ sub: "u1", aud, sid: "s1" });
            const claims = verifyAccessToken(t, aud);
            expect(claims).toEqual({ sub: "u1", aud, sid: "s1", exp: expect.any(Number) });
            // expires in ACCESS_TOKEN_TTL_MIN (live sockets disconnect at this moment)
            expect(claims.exp! * 1000).toBeGreaterThan(Date.now());
        }
    });

    it("a token is rejected outside its audience (patient → staff, staff → platform)", () => {
        const patient = signAccessToken({ sub: "p1", aud: "patient", sid: "s" });
        const staff = signAccessToken({ sub: "u1", aud: "staff", sid: "s" });
        expect(() => verifyAccessToken(patient, "staff")).toThrow(AppError);
        expect(() => verifyAccessToken(staff, "platform")).toThrow(AppError);
    });

    it("rejects expired, tampered and alg=none tokens", () => {
        const expired = jwt.sign({ sid: "s" }, process.env.JWT_SECRET!, {
            subject: "u",
            audience: "staff",
            issuer: "clinic-queue",
            expiresIn: -10,
        });
        expect(() => verifyAccessToken(expired, "staff")).toThrow(AppError);

        const good = signAccessToken({ sub: "u1", aud: "staff", sid: "s" });
        const [h, p] = good.split(".");
        const forgedPayload = Buffer.from(
            JSON.stringify({
                sid: "s",
                sub: "admin",
                aud: "staff",
                iss: "clinic-queue",
                exp: 9999999999,
            }),
        ).toString("base64url");
        expect(() =>
            verifyAccessToken(`${h}.${forgedPayload}.${good.split(".")[2]}`, "staff"),
        ).toThrow(AppError);

        const none = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${p}.`;
        expect(() => verifyAccessToken(none, "staff")).toThrow(AppError);
    });

    it("reads Bearer tokens", () => {
        expect(bearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi");
        expect(bearerToken("Basic xyz")).toBeNull();
        expect(bearerToken(undefined)).toBeNull();
    });
});
