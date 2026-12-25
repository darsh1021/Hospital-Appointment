import rateLimit, { type AugmentedRequest, type Options } from "express-rate-limit";
import type { RequestHandler } from "express";
import { errors } from "../utils/errors.js";

/**
 * Per-IP request limits. Counts are kept in memory, which is correct for ONE server process.
 * When we run several instances, switch the store to Redis (rate-limit-redis) so they share counts.
 * OTP sends have their own, stricter per-phone limits in utils/otp.ts (stored in the database).
 *
 * Behind a proxy / load balancer, set TRUST_PROXY so req.ip is the real client and not the proxy.
 */
const limiter = (
    windowMs: number,
    limit: number,
    message: string,
    extra: Partial<Options> = {},
): RequestHandler =>
    rateLimit({
        windowMs,
        limit,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        handler: (req, _res, next) => {
            const resetAt =
                (req as AugmentedRequest).rateLimit?.resetTime?.getTime() ?? Date.now() + windowMs;
            next(
                errors.rateLimited(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)), message),
            );
        },
        ...extra,
    });

/** Whole API: generous, only stops runaway scripts. 300 requests / minute / IP. */
export const apiRateLimit = (limit = 300) =>
    limiter(60_000, limit, "Too many requests. Please slow down.");

/**
 * Password logins: 30 failed attempts / 15 minutes / IP. Successful logins don't count.
 * Kept loose on purpose: a whole clinic usually shares one internet connection (one IP).
 * The strict limit is per account (loginAccountRateLimit).
 */
export const loginRateLimit = (limit = 30) =>
    limiter(15 * 60_000, limit, "Too many login attempts. Please try again in a few minutes.", {
        skipSuccessfulRequests: true,
    });

/**
 * Password logins per ACCOUNT: 5 failed attempts / 15 minutes for the same email or phone,
 * whatever IP they come from. Stops slow password guessing spread across many IPs.
 */
export const loginAccountRateLimit = (limit = 5) =>
    limiter(
        15 * 60_000,
        limit,
        "Too many failed logins for this account. Try again in 15 minutes.",
        {
            skipSuccessfulRequests: true,
            keyGenerator: (req) => {
                const body = req.body as { identifier?: unknown; email?: unknown } | undefined;
                const id = body?.identifier ?? body?.email;
                return `acct:${typeof id === "string" ? id.trim().toLowerCase().slice(0, 254) : "-"}`;
            },
        },
    );

/** OTP code checks: 20 / 15 minutes / IP, on top of the 5-attempts-per-code limit. */
export const otpVerifyRateLimit = (limit = 20) =>
    limiter(15 * 60_000, limit, "Too many attempts. Please request a new code later.");

/** Public, unauthenticated endpoints (booking page, tracking page): 60 / minute / IP. */
export const publicRateLimit = (limit = 60) =>
    limiter(60_000, limit, "Too many requests. Please slow down.");

/** New organization sign-ups: 5 / hour / IP (stops scripted fake sign-ups). */
export const signupRateLimit = (limit = 5) =>
    limiter(60 * 60_000, limit, "Too many sign-ups from this network. Please try again later.");

/**
 * TEMPORARY phone-only patient login (no OTP): every attempt counts, since none "fails".
 * 20 logins / 15 minutes per IP slows down anyone stepping through mobile numbers.
 */
export const phoneLoginRateLimit = (limit = 20) =>
    limiter(
        15 * 60_000,
        limit,
        "Too many logins from this network. Please try again in a few minutes.",
    );
