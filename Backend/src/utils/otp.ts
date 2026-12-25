import { randomInt } from "node:crypto";
import { hmacSha256Hex, safeEqual } from "./crypto.js";

/**
 * OTP rules (used by the OtpChallenge table):
 *   - 6 random digits from the CSPRNG.
 *   - Stored ONLY as HMAC(OTP_PEPPER, phone:purpose:code). A DB leak can't be brute-forced
 *     offline without the pepper, and a code for one phone/purpose is useless for another.
 *   - Valid 5 minutes, at most 5 wrong attempts per challenge.
 *   - Rate limits per phone and per IP stop SMS-bombing and our SMS bill exploding.
 */
export const OTP_POLICY = {
    digits: 6,
    ttlSec: 5 * 60,
    maxAttempts: 5,
    /** Minimum gap between two OTPs to the same phone. */
    resendCooldownSec: 30,
    /** Max OTPs to one phone per window. */
    perPhone: { max: 3, windowSec: 10 * 60 },
    /** Max OTPs from one IP per window (one person trying many numbers). */
    perIp: { max: 10, windowSec: 60 * 60 },
} as const;

export type OtpPurpose = "LOGIN" | "BOOKING" | "PHONE_CHANGE" | "STAFF_PASSWORD_RESET";

/** "042917": leading zeros kept. */
export const generateOtp = (digits: number = OTP_POLICY.digits): string =>
    String(randomInt(0, 10 ** digits)).padStart(digits, "0");

export const hashOtp = (code: string, phone: string, purpose: OtpPurpose, pepper: string): string =>
    hmacSha256Hex(pepper, `${phone}:${purpose}:${code}`);

export const verifyOtpHash = (
    code: string,
    phone: string,
    purpose: OtpPurpose,
    pepper: string,
    storedHash: string,
): boolean => /^\d+$/.test(code) && safeEqual(hashOtp(code, phone, purpose, pepper), storedHash);

export const otpExpiry = (now: Date): Date => new Date(now.getTime() + OTP_POLICY.ttlSec * 1000);

// ── Rate limiting (pure: the caller loads the recent send timestamps from OtpChallenge) ──

export type OtpRateLimitInput = {
    now: Date;
    /** createdAt of recent challenges to this phone (any order). */
    recentForPhone: Date[];
    /** createdAt of recent challenges from this IP (any order). */
    recentForIp: Date[];
};

export type OtpRateLimitResult =
    | { allowed: true }
    | { allowed: false; retryAfterSec: number; reason: "COOLDOWN" | "PHONE_LIMIT" | "IP_LIMIT" };

/**
 * May we send another OTP right now? If not, how long until we may (for the Retry-After header).
 * Checks, in order: 30s resend cooldown, 3 per 10 min per phone, 10 per hour per IP.
 */
export const checkOtpRateLimit = ({
    now,
    recentForPhone,
    recentForIp,
}: OtpRateLimitInput): OtpRateLimitResult => {
    const t = now.getTime();
    const secsUntil = (ms: number) => Math.max(1, Math.ceil((ms - t) / 1000));

    const phoneTimes = recentForPhone.map((d) => d.getTime()).sort((a, b) => b - a); // newest first
    if (phoneTimes.length && t - phoneTimes[0] < OTP_POLICY.resendCooldownSec * 1000) {
        return {
            allowed: false,
            reason: "COOLDOWN",
            retryAfterSec: secsUntil(phoneTimes[0] + OTP_POLICY.resendCooldownSec * 1000),
        };
    }

    const limit = (times: number[], max: number, windowSec: number) => {
        const inWindow = times.filter((x) => t - x < windowSec * 1000).sort((a, b) => a - b); // oldest first
        // The (count - max + 1)-th oldest send must age out before another is allowed.
        return inWindow.length >= max
            ? secsUntil(inWindow[inWindow.length - max] + windowSec * 1000)
            : 0;
    };

    const phoneWait = limit(phoneTimes, OTP_POLICY.perPhone.max, OTP_POLICY.perPhone.windowSec);
    if (phoneWait) return { allowed: false, reason: "PHONE_LIMIT", retryAfterSec: phoneWait };

    const ipWait = limit(
        recentForIp.map((d) => d.getTime()),
        OTP_POLICY.perIp.max,
        OTP_POLICY.perIp.windowSec,
    );
    if (ipWait) return { allowed: false, reason: "IP_LIMIT", retryAfterSec: ipWait };

    return { allowed: true };
};
