import type { RequestHandler } from "express";
import type { PlatformRole } from "../../generated/prisma/client.js";
import { AppError, errors } from "../utils/errors.js";
import { type Audience, bearerToken, verifyAccessToken } from "../utils/jwt.js";

/**
 * Who is calling. Set on req.auth by the require* middleware below.
 *   staff    → a User (clinic owner, doctor, receptionist). Clinic rights come later from requireClinicAccess.
 *   patient  → a PatientAccount (logged in with phone OTP).
 *   platform → one of OUR staff (super admin, finance, support).
 */
export type AuthContext =
    | { kind: "staff"; id: string; sessionId: string; name: string; mustChangePassword: boolean }
    | { kind: "patient"; id: string; sessionId: string; phone: string }
    | { kind: "platform"; id: string; sessionId: string; name: string; role: PlatformRole };

/**
 * Session lookups the middleware needs. Each returns null when the session is unknown, revoked,
 * expired, or its owner is deactivated, so a logout, a "log out all devices", or disabling a
 * staff member takes effect on the very next request, not when the 15-minute token expires.
 * The Prisma implementation is in authStore.ts; tests pass an in-memory one.
 */
export type AuthStore = {
    findStaffSession(
        sessionId: string,
        userId: string,
        now: Date,
    ): Promise<{ name: string; mustChangePassword: boolean } | null>;
    findPatientSession(
        sessionId: string,
        accountId: string,
        now: Date,
    ): Promise<{ phone: string } | null>;
    findPlatformSession(
        sessionId: string,
        platformUserId: string,
        now: Date,
    ): Promise<{ name: string; role: PlatformRole } | null>;
};

export type AuthOptions = {
    clock?: () => Date;
};

const tokenFrom = (header: string | undefined, aud: Audience) => {
    const token = bearerToken(header);
    if (!token) throw errors.unauthorized("Please log in.");
    return verifyAccessToken(token, aud); // throws 401 on bad signature / expiry / wrong audience
};

export const createAuth = (store: AuthStore, opts: AuthOptions = {}) => {
    const clock = opts.clock ?? (() => new Date());
    const staffGuard =
        (allowPendingPasswordChange: boolean): RequestHandler =>
        (req, _res, next) => {
            (async () => {
                const claims = tokenFrom(req.get("authorization"), "staff");
                const session = await store.findStaffSession(claims.sid, claims.sub, clock());
                if (!session) throw errors.unauthorized();
                if (session.mustChangePassword && !allowPendingPasswordChange) {
                    throw new AppError(
                        403,
                        "PASSWORD_CHANGE_REQUIRED",
                        "Please set your own password before continuing.",
                    );
                }
                req.auth = { kind: "staff", id: claims.sub, sessionId: claims.sid, ...session };
            })().then(() => next(), next);
        };

    /** Staff route. Blocks people still on a temporary password (403 PASSWORD_CHANGE_REQUIRED). */
    const requireStaff = staffGuard(false);
    /** Only for /me, /password and /logout-all: lets someone on a temporary password change it. */
    const requireStaffAllowPasswordChange = staffGuard(true);

    const requirePatient: RequestHandler = (req, _res, next) => {
        (async () => {
            const claims = tokenFrom(req.get("authorization"), "patient");
            const session = await store.findPatientSession(claims.sid, claims.sub, clock());
            if (!session) throw errors.unauthorized();
            req.auth = {
                kind: "patient",
                id: claims.sub,
                sessionId: claims.sid,
                phone: session.phone,
            };
        })().then(() => next(), next);
    };

    /**
     * Patient login is optional (public booking, tracking page): attaches req.auth when a valid
     * patient token is sent, carries on anonymously when none is sent, and still rejects a
     * token that is present but invalid (so a stale login doesn't silently look anonymous).
     */
    const optionalPatient: RequestHandler = (req, res, next) => {
        if (!req.get("authorization")) return next();
        requirePatient(req, res, next);
    };

    const requirePlatform: RequestHandler = (req, _res, next) => {
        (async () => {
            const claims = tokenFrom(req.get("authorization"), "platform");
            const session = await store.findPlatformSession(claims.sid, claims.sub, clock());
            if (!session) throw errors.unauthorized();
            req.auth = { kind: "platform", id: claims.sub, sessionId: claims.sid, ...session };
        })().then(() => next(), next);
    };

    /**
     * Platform role gate, used after requirePlatform: requirePlatformRole("SUPER_ADMIN", "FINANCE").
     * SUPER_ADMIN always passes.
     */
    const requirePlatformRole =
        (...roles: PlatformRole[]): RequestHandler =>
        (req, _res, next) => {
            const auth = req.auth;
            if (auth?.kind !== "platform") return next(errors.unauthorized());
            if (auth.role === "SUPER_ADMIN" || roles.includes(auth.role)) return next();
            next(errors.forbidden("Your platform role can't do this."));
        };

    return {
        requireStaff,
        requireStaffAllowPasswordChange,
        requirePatient,
        optionalPatient,
        requirePlatform,
        requirePlatformRole,
    };
};
