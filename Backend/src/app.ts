import cookieParser from "cookie-parser";
import express, { type Express, type Router } from "express";
import { env } from "./config/env.js";
import { corsPolicy, securityHeaders } from "./middleware/security.js";
import { requestContext } from "./middleware/requestContext.js";
import { apiRateLimit } from "./middleware/rateLimit.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { ok } from "./utils/http.js";
import { AppError } from "./utils/errors.js";
import { SWAGGER_UI_CSP, buildOpenApi, swaggerUiHtml } from "./docs/openapi.js";

export type AppOptions = {
    /** Mounted under /api. */
    apiRouter?: Router;
    /** Readiness probe: resolves when the database answers. */
    checkDatabase?: () => Promise<void>;
    corsOrigins?: string[];
    trustProxy?: number;
    apiRequestsPerMinute?: number;
    /** Serve /api/openapi.json and the /api/docs browser. Default: everywhere except production. */
    apiDocs?: boolean;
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

    // API description for the frontend team (development): generated from the routes themselves
    if (opts.apiRouter && (opts.apiDocs ?? env.NODE_ENV !== "production")) {
        const router = opts.apiRouter;
        let spec: ReturnType<typeof buildOpenApi> | null = null;
        app.get("/api/openapi.json", (req, res) => {
            spec ??= buildOpenApi(router, {
                version: "1.0.0",
                serverUrl: `${req.protocol}://${req.get("host")}`,
            });
            res.json(spec);
        });
        app.get("/api/docs", (_req, res) => {
            res.setHeader("Content-Security-Policy", SWAGGER_UI_CSP);
            res.type("html").send(swaggerUiHtml("/api/openapi.json"));
        });
    }

    app.use("/api", apiRateLimit(opts.apiRequestsPerMinute));
    if (opts.apiRouter) app.use("/api", opts.apiRouter);

    app.use(notFound);
    app.use(errorHandler);
    return app;
};
