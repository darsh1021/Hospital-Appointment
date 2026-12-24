import cors, { type CorsOptions } from "cors";
import helmet from "helmet";
import type { RequestHandler } from "express";

/**
 * Security headers for a JSON API (helmet's defaults: no sniffing, no framing, HSTS in prod…).
 * The API serves no HTML, so the CSP can lock everything down.
 */
export const securityHeaders = (): RequestHandler =>
    helmet({
        contentSecurityPolicy: {
            directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
        },
        crossOriginResourcePolicy: { policy: "same-site" },
    });

/**
 * Only the listed frontend origins may call the API from a browser (CORS_ORIGINS in .env).
 * Requests with no Origin (curl, server-to-server, mobile apps) are allowed: CORS is a browser rule,
 * real protection is the auth token. Unknown origins get no CORS headers, so the browser blocks them.
 */
export const corsPolicy = (allowedOrigins: string[]): RequestHandler => {
    const allowed = new Set(allowedOrigins);
    const options: CorsOptions = {
        origin: (origin, callback) => callback(null, !origin || allowed.has(origin)),
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id", "Idempotency-Key"],
        exposedHeaders: ["X-Request-Id", "Retry-After", "RateLimit", "RateLimit-Policy"],
        maxAge: 600,
    };
    return cors(options);
};
