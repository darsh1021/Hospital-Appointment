import cookieParser from "cookie-parser";
import express, { type Express, type Router } from "express";
import { env } from "./config/env.js";
import { corsPolicy, securityHeaders } from "./middleware/security.js";
import { requestContext } from "./middleware/requestContext.js";
import { apiRateLimit } from "./middleware/rateLimit.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { ok } from "./utils/http.js";
import { AppError } from "./utils/errors.js";

export type AppOptions = {
    /** Mounted under /api. */
    apiRouter?: Router;
    /** Readiness probe: resolves when the database answers. */
    checkDatabase?: () => Promise<void>;
    corsOrigins?: string[];
    trustProxy?: number;
    apiRequestsPerMinute?: number;
};

/**
 * Builds the Express app (no listening, no DB connection) so tests can create one cheaply.
 * Order matters:
 *   request id + log → security headers → CORS → JSON body (100 KB max) → cookies → rate limit
 *   → health probes → /api routes → 404 → error handler (always last)
 */
export const createApp = (opts: AppOptions = {}): Express => {
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", opts.trustProxy ?? env.TRUST_PROXY);

    app.use(requestContext);
    app.use(securityHeaders());
    app.use(corsPolicy(opts.corsOrigins ?? env.CORS_ORIGINS));
    app.use(express.json({ limit: "100kb" }));
    app.use(cookieParser()); // refresh-token cookies (httpOnly), read only by the auth routes

    /** Liveness: the process is up. Never touches the database. */
    app.get("/health", (_req, res) => ok(res, { status: "ok" }));

    /** Readiness: the database answers too (for the load balancer / deploy checks). */
    app.get("/ready", (_req, res, next) => {
        const check = opts.checkDatabase ?? (async () => undefined);
        check().then(
            () => ok(res, { status: "ready" }),
            () => next(new AppError(503, "SERVICE_UNAVAILABLE", "The database is not reachable.")),
        );
    });

    app.use("/api", apiRateLimit(opts.apiRequestsPerMinute));
    if (opts.apiRouter) app.use("/api", opts.apiRouter);

    app.use(notFound);
    app.use(errorHandler);
    return app;
};
