import { Prisma } from "../../generated/prisma/client.js";
import { ZodError } from "zod";

/**
 * Every expected failure is an AppError: an HTTP status, a stable machine-readable `code`
 * the frontend can switch on, and a human message. Unexpected errors become 500 INTERNAL.
 */
export type ErrorCode =
    | "BAD_REQUEST"
    | "VALIDATION_FAILED"
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "CONFLICT"
    | "RATE_LIMITED"
    | "PAYLOAD_TOO_LARGE"
    | "SERVICE_UNAVAILABLE"
    | "BOOKING_CLOSED"
    | "SESSION_FULL"
    | "SUBSCRIPTION_INACTIVE"
    | "PLAN_LIMIT_REACHED"
    | "FEATURE_NOT_IN_PLAN"
    | "QUEUE_CHANGED"
    | "INVALID_CREDENTIALS"
    | "PASSWORD_CHANGE_REQUIRED"
    | "OTP_INVALID"
    | "OTP_EXPIRED"
    | "INTERNAL";

export class AppError extends Error {
    constructor(
        public readonly status: number,
        public readonly code: ErrorCode,
        message: string,
        public readonly details?: unknown,
        /** Seconds the client should wait before retrying (sent as Retry-After). */
        public readonly retryAfterSec?: number,
    ) {
        super(message);
        this.name = "AppError";
    }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

/** Shorthand constructors: `throw errors.notFound("Clinic")`. */
export const errors = {
    badRequest: (message: string, details?: unknown) =>
        new AppError(400, "BAD_REQUEST", message, details),
    validation: (details: unknown, message = "Some fields are invalid.") =>
        new AppError(422, "VALIDATION_FAILED", message, details),
    unauthorized: (message = "Please log in again.") => new AppError(401, "UNAUTHORIZED", message),
    forbidden: (message = "You don't have access to this.") =>
        new AppError(403, "FORBIDDEN", message),
    notFound: (entity = "Resource") => new AppError(404, "NOT_FOUND", `${entity} not found.`),
    conflict: (message: string, details?: unknown) =>
        new AppError(409, "CONFLICT", message, details),
    rateLimited: (retryAfterSec: number, message = "Too many attempts. Please try again later.") =>
        new AppError(429, "RATE_LIMITED", message, { retryAfterSec }, retryAfterSec),
    bookingClosed: (message: string, details?: unknown) =>
        new AppError(409, "BOOKING_CLOSED", message, details),
    sessionFull: (maxTokens: number) =>
        new AppError(409, "SESSION_FULL", `All ${maxTokens} tokens for this session are booked.`, {
            maxTokens,
        }),
    subscriptionInactive: (status: string) =>
        new AppError(402, "SUBSCRIPTION_INACTIVE", "This clinic's subscription is not active.", {
            status,
        }),
    planLimit: (message: string, details?: unknown) =>
        new AppError(403, "PLAN_LIMIT_REACHED", message, details),
    /** Optimistic-lock failure: someone else moved the queue first (double-tap on Next etc.). */
    queueChanged: () =>
        new AppError(409, "QUEUE_CHANGED", "The queue changed. Refresh and try again."),
    internal: (message = "Something went wrong.") => new AppError(500, "INTERNAL", message),
};

/** Turn zod issues into a compact { field: message } map for the frontend. */
export const zodToDetails = (e: ZodError): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const issue of e.issues) {
        const key = issue.path.join(".") || "_";
        if (!out[key]) out[key] = issue.message;
    }
    return out;
};

/**
 * Normalise anything thrown into an AppError.
 * Known Prisma errors map to 404/409 instead of leaking a 500 with SQL details.
 */
export const toAppError = (e: unknown): AppError => {
    if (isAppError(e)) return e;
    if (e instanceof ZodError) return errors.validation(zodToDetails(e));
    if (e instanceof Prisma.PrismaClientKnownRequestError) {
        switch (e.code) {
            case "P2002": {
                const target = (e.meta?.target as string[] | string | undefined) ?? "field";
                const fields = Array.isArray(target) ? target.join(", ") : target;
                return errors.conflict(`A record with this ${fields} already exists.`, { fields });
            }
            case "P2025":
                return errors.notFound();
            case "P2003":
                return errors.conflict("This record is still referenced by other data.");
        }
    }
    return errors.internal();
};
