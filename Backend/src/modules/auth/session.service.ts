import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import { generateRefreshToken, sha256Hex } from "../../utils/crypto.js";
import { errors } from "../../utils/errors.js";
import { signAccessToken } from "../../utils/jwt.js";

/**
 * Login sessions (database side), shared by the three kinds of login. No req/res here:
 * the cookie and response helpers are in session.http.ts.
 *
 *   access token   short-lived JWT (15 min) sent as "Authorization: Bearer …"; carries the session id
 *   refresh token  long random string, kept in an httpOnly cookie that page JavaScript can't read
 *                  (so an XSS bug can't steal it); only its sha256 is stored in the database
 *
 * Refreshing ROTATES the refresh token: every refresh gives a new one and the old one stops
 * working. Sessions have an absolute lifetime (30 days for customers, 8 hours for our staff).
 * Staff and patient sessions live in AuthSession; platform staff sessions in PlatformSession.
 */
export type SessionKind = "staff" | "patient" | "platform";

export type ClientMeta = { ip?: string; userAgent?: string };

export type IssuedSession = {
    sessionId: string;
    accessToken: string;
    accessTokenExpiresAt: Date;
    refreshToken: string;
    refreshTokenExpiresAt: Date;
};

const refreshLifetimeMs = (kind: SessionKind) =>
    kind === "platform"
        ? env.PLATFORM_SESSION_TTL_HOURS * 3_600_000
        : env.REFRESH_TOKEN_TTL_DAYS * 86_400_000;

const accessToken = (kind: SessionKind, subjectId: string, sessionId: string, now: Date) => ({
    accessToken: signAccessToken({ sub: subjectId, aud: kind, sid: sessionId }),
    accessTokenExpiresAt: new Date(now.getTime() + env.ACCESS_TOKEN_TTL_MIN * 60_000),
});

/** Create a session row and the tokens for it. */
export const issueSession = async (
    kind: SessionKind,
    subjectId: string,
    meta: ClientMeta,
    now = new Date(),
): Promise<IssuedSession> => {
    const refreshToken = generateRefreshToken();
    const refreshTokenExpiresAt = new Date(now.getTime() + refreshLifetimeMs(kind));
    const data = {
        refreshTokenHash: sha256Hex(refreshToken),
        expiresAt: refreshTokenExpiresAt,
        ip: meta.ip,
        userAgent: meta.userAgent,
    };
    const session =
        kind === "platform"
            ? await prisma.platformSession.create({ data: { ...data, platformUserId: subjectId } })
            : await prisma.authSession.create({
                  data:
                      kind === "staff"
                          ? { ...data, userId: subjectId }
                          : { ...data, patientAccountId: subjectId },
              });
    return {
        sessionId: session.id,
        ...accessToken(kind, subjectId, session.id, now),
        refreshToken,
        refreshTokenExpiresAt,
    };
};

type SessionRow = {
    id: string;
    subjectId: string;
    expiresAt: Date;
    revokedAt: Date | null;
    ownerActive: boolean;
};

const findByRefreshHash = async (kind: SessionKind, hash: string): Promise<SessionRow | null> => {
    if (kind === "platform") {
        const s = await prisma.platformSession.findUnique({
            where: { refreshTokenHash: hash },
            select: {
                id: true,
                platformUserId: true,
                expiresAt: true,
                revokedAt: true,
                platformUser: { select: { isActive: true } },
            },
        });
        if (!s) return null;
        const allowed = s.platformUser.isActive;
        return {
            id: s.id,
            subjectId: s.platformUserId,
            expiresAt: s.expiresAt,
            revokedAt: s.revokedAt,
            ownerActive: allowed,
        };
    }
    const s = await prisma.authSession.findUnique({
        where: { refreshTokenHash: hash },
        select: {
            id: true,
            userId: true,
            patientAccountId: true,
            expiresAt: true,
            revokedAt: true,
            user: { select: { isActive: true } },
        },
    });
    if (!s) return null;
    const subjectId = kind === "staff" ? s.userId : s.patientAccountId;
    if (!subjectId) return null; // a patient refresh token can't refresh a staff session and vice versa
    const ownerActive = kind === "staff" ? !!s.user?.isActive : true;
    return { id: s.id, subjectId, expiresAt: s.expiresAt, revokedAt: s.revokedAt, ownerActive };
};

/**
 * Exchange a refresh token for a new access token AND a new refresh token.
 * The swap is a conditional update on the old hash, so two simultaneous refreshes with the same
 * token can't both succeed.
 */
export const rotateSession = async (
    kind: SessionKind,
    presentedToken: string | null,
    meta: ClientMeta,
    now = new Date(),
): Promise<IssuedSession> => {
    if (!presentedToken || presentedToken.length > 200) throw errors.unauthorized();
    const oldHash = sha256Hex(presentedToken);
    const s = await findByRefreshHash(kind, oldHash);
    if (!s || s.revokedAt || s.expiresAt <= now || !s.ownerActive) throw errors.unauthorized();

    const refreshToken = generateRefreshToken();
    const where = { id: s.id, refreshTokenHash: oldHash, revokedAt: null };
    const data = {
        refreshTokenHash: sha256Hex(refreshToken),
        ip: meta.ip,
        userAgent: meta.userAgent,
    };
    const { count } =
        kind === "platform"
            ? await prisma.platformSession.updateMany({ where, data })
            : await prisma.authSession.updateMany({ where, data });
    if (count !== 1) throw errors.unauthorized();

    return {
        sessionId: s.id,
        ...accessToken(kind, s.subjectId, s.id, now),
        refreshToken,
        refreshTokenExpiresAt: s.expiresAt,
    };
};

/** Log out one session. Idempotent. */
export const revokeSession = async (kind: SessionKind, sessionId: string, now = new Date()) => {
    const where = { id: sessionId, revokedAt: null };
    if (kind === "platform")
        await prisma.platformSession.updateMany({ where, data: { revokedAt: now } });
    else await prisma.authSession.updateMany({ where, data: { revokedAt: now } });
};

/** Log out by refresh token (used when the access token has already expired). */
export const revokeByRefreshToken = async (
    kind: SessionKind,
    presentedToken: string | null,
    now = new Date(),
) => {
    if (!presentedToken || presentedToken.length > 200) return;
    const s = await findByRefreshHash(kind, sha256Hex(presentedToken));
    if (s) await revokeSession(kind, s.id, now);
};

/** "Log out of all devices", optionally keeping the current one. Returns how many were ended. */
export const revokeAllSessions = async (
    kind: SessionKind,
    subjectId: string,
    opts: { exceptSessionId?: string } = {},
    now = new Date(),
): Promise<number> => {
    const notThis = opts.exceptSessionId ? { id: { not: opts.exceptSessionId } } : {};
    if (kind === "platform") {
        return (
            await prisma.platformSession.updateMany({
                where: { platformUserId: subjectId, revokedAt: null, ...notThis },
                data: { revokedAt: now },
            })
        ).count;
    }
    const owner = kind === "staff" ? { userId: subjectId } : { patientAccountId: subjectId };
    return (
        await prisma.authSession.updateMany({
            where: { ...owner, revokedAt: null, ...notThis },
            data: { revokedAt: now },
        })
    ).count;
};
