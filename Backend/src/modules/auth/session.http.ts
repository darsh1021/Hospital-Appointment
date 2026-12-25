import type { Request, Response } from "express";
import { isProd } from "../../config/env.js";
import type { ClientMeta, IssuedSession, SessionKind } from "./session.service.js";

/** Who is logging in from where (stored on the session row; user agent capped at 255 chars). */
export const clientMeta = (req: Request): ClientMeta => ({
    ip: req.ip,
    userAgent: req.get("user-agent")?.slice(0, 255),
});

// ── Refresh-token cookie ─────────────────────────────────────────────────────
// One cookie per kind, scoped to that kind's auth path, so it's only ever sent to the refresh /
// logout endpoints. httpOnly (no JavaScript access), SameSite=Strict (not sent on cross-site
// requests: blocks CSRF), Secure in production (HTTPS only).

export const REFRESH_COOKIE: Record<SessionKind, { name: string; path: string }> = {
    staff: { name: "cq_rt_staff", path: "/api/auth/staff" },
    patient: { name: "cq_rt_patient", path: "/api/auth/patient" },
    platform: { name: "cq_rt_platform", path: "/api/platform/auth" },
};

export const readRefreshCookie = (req: Request, kind: SessionKind): string | null => {
    const v = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE[kind].name];
    return typeof v === "string" && v ? v : null;
};

export const clearRefreshCookie = (res: Response, kind: SessionKind) =>
    res.clearCookie(REFRESH_COOKIE[kind].name, {
        path: REFRESH_COOKIE[kind].path,
        httpOnly: true,
        sameSite: "strict",
        secure: isProd,
    });

/** Set the refresh cookie and return the JSON part of a login/refresh response. */
export const sessionResponse = (res: Response, kind: SessionKind, s: IssuedSession) => {
    res.cookie(REFRESH_COOKIE[kind].name, s.refreshToken, {
        httpOnly: true,
        secure: isProd,
        sameSite: "strict",
        path: REFRESH_COOKIE[kind].path,
        expires: s.refreshTokenExpiresAt,
    });
    res.setHeader("Cache-Control", "no-store"); // tokens must never be cached by a proxy or browser
    return {
        accessToken: s.accessToken,
        accessTokenExpiresAt: s.accessTokenExpiresAt.toISOString(),
        sessionExpiresAt: s.refreshTokenExpiresAt.toISOString(),
    };
};
