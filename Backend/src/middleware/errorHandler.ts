import type { ErrorRequestHandler, RequestHandler } from "express";
import { AppError, errors, toAppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/** Unknown route → 404 in the standard error shape (must be mounted after all routers). */
export const notFound: RequestHandler = (req, _res, next) => {
    next(new AppError(404, "NOT_FOUND", `No route for ${req.method} ${req.path}.`));
};

/** Errors thrown by express.json() itself, before any handler runs. */
const bodyParserError = (err: unknown): AppError | null => {
    const e = err as { type?: string; status?: number };
    if (e?.type === "entity.parse.failed")
        return errors.badRequest("The request body is not valid JSON.");
    if (e?.type === "entity.too.large")
        return new AppError(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    if (e?.type === "encoding.unsupported" || e?.type === "charset.unsupported") {
        return new AppError(415, "BAD_REQUEST", "Unsupported request encoding.");
    }
    return null;
};

/**
 * The single place errors become HTTP responses:
 *   { success: false, error: { code, message, details?, requestId } }
 * - Expected errors (AppError) keep their status, code and details.
 * - Anything else is logged with its stack and returned as a generic 500, so internals
 *   (SQL, file paths, hostnames) never reach the client.
 */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err); // let Express close the half-sent response

    const appError = bodyParserError(err) ?? toAppError(err);

    if (appError.status >= 500) {
        logger.error("unhandled error", {
            requestId: req.id,
            method: req.method,
            path: req.originalUrl.split("?")[0],
            err,
        });
    }
    if (appError.retryAfterSec) res.setHeader("Retry-After", String(appError.retryAfterSec));

    res.status(appError.status).json({
        success: false,
        error: {
            code: appError.code,
            message: appError.message,
            ...(appError.details !== undefined && appError.status < 500
                ? { details: appError.details }
                : {}),
            requestId: req.id,
        },
    });
};
