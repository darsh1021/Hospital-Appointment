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

/** Password logins: 10 failed attempts / 15 minutes / IP. Successful logins don't count. */
export const loginRateLimit = (limit = 10) =>
    limiter(15 * 60_000, limit, "Too many login attempts. Please try again in a few minutes.", {
        skipSuccessfulRequests: true,
    });

/** Public, unauthenticated endpoints (booking page, tracking page): 60 / minute / IP. */
export const publicRateLimit = (limit = 60) =>
    limiter(60_000, limit, "Too many requests. Please slow down.");
