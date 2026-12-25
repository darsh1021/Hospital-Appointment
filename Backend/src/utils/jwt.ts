import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { errors } from "./errors.js";

/**
 * Three kinds of login, three token "audiences". A token is only accepted where its audience matches,
 * so a patient token can't call staff routes and a clinic token can never reach the admin app.
 *   staff    → User (clinic owners, doctors, receptionists)      signed with JWT_SECRET
 *   patient  → PatientAccount                                     signed with JWT_SECRET
 *   platform → PlatformUser (our staff)                           signed with PLATFORM_JWT_SECRET
 *
 * Access tokens are short-lived (ACCESS_TOKEN_TTL_MIN). Long-lived sessions use opaque refresh
 * tokens stored hashed in AuthSession / PlatformSession (see crypto.generateRefreshToken).
 */
export type Audience = "staff" | "patient" | "platform";

export type AccessClaims = {
    /** Id of the User / PatientAccount / PlatformUser. */
    sub: string;
    aud: Audience;
    /** Id of the session row: lets a logout or revocation kill the access token early. */
    sid: string;
    /** Expiry (seconds since 1970), present on verified tokens. Live sockets disconnect then. */
    exp?: number;
};

const ISSUER = "clinic-queue";
const ALGORITHM = "HS256" as const;

const secretFor = (aud: Audience) =>
    aud === "platform" ? env.PLATFORM_JWT_SECRET : env.JWT_SECRET;

export const signAccessToken = (claims: AccessClaims, ttlMin = env.ACCESS_TOKEN_TTL_MIN): string =>
    jwt.sign({ sid: claims.sid }, secretFor(claims.aud), {
        algorithm: ALGORITHM,
        subject: claims.sub,
        audience: claims.aud,
        issuer: ISSUER,
        expiresIn: ttlMin * 60,
    });

/**
 * Verify signature, expiry, issuer AND audience. Throws 401 UNAUTHORIZED on any problem
 * (never says which, so attackers learn nothing).
 */
export const verifyAccessToken = (token: string, expected: Audience): AccessClaims => {
    try {
        const payload = jwt.verify(token, secretFor(expected), {
            algorithms: [ALGORITHM],
            audience: expected,
            issuer: ISSUER,
            clockTolerance: 5, // seconds of clock skew between machines
        }) as jwt.JwtPayload;
        if (typeof payload.sub !== "string" || typeof payload.sid !== "string")
            throw new Error("malformed");
        return { sub: payload.sub, aud: expected, sid: payload.sid, exp: payload.exp };
    } catch {
        throw errors.unauthorized();
    }
};

/** Pull the token from "Authorization: Bearer <token>". */
export const bearerToken = (authorizationHeader: string | undefined): string | null => {
    const m = /^Bearer\s+(\S+)$/i.exec(authorizationHeader ?? "");
    return m ? m[1] : null;
};
