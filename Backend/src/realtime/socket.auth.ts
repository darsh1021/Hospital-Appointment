import { prismaAuthStore } from "../middleware/authStore.js";
import { decideClinicAccess } from "../middleware/clinicAccess.js";
import { prismaClinicAccessStore } from "../middleware/clinicAccessStore.js";
import { AppError, errors } from "../utils/errors.js";
import { verifyAccessToken } from "../utils/jwt.js";

/**
 * Who is on the other end of a socket. Decided once, when the socket connects, from the same
 * access token the REST API uses (sent as `auth: { token, kind }`), and checked against the
 * database session, so a logged-out or deactivated user can't connect.
 *
 *   staff     may watch sessions and the board of clinics they work at
 *   patient   may watch their own tokens (any family member on their phone)
 *   guest     no token: may only follow a tracking code, and only if the clinic allows it
 */
export type SocketUser =
    | { kind: "staff"; id: string; expiresAt: Date }
    | { kind: "patient"; id: string; expiresAt: Date }
    | { kind: "guest" };

export const authenticateSocket = async (
    auth: { token?: unknown; kind?: unknown } | undefined,
    now = new Date(),
): Promise<SocketUser> => {
    const token = typeof auth?.token === "string" ? auth.token : null;
    if (!token) return { kind: "guest" };
    const kind = auth?.kind === "patient" ? "patient" : "staff";

    const claims = verifyAccessToken(token, kind); // throws 401 on bad / expired / wrong audience
    const expiresAt = new Date((claims.exp ?? 0) * 1000);
    if (kind === "staff") {
        const s = await prismaAuthStore.findStaffSession(claims.sid, claims.sub, now);
        if (!s) throw errors.unauthorized("Your session has ended. Please log in again.");
        if (s.mustChangePassword) {
            throw new AppError(403, "PASSWORD_CHANGE_REQUIRED", "Set your own password first.");
        }
        return { kind: "staff", id: claims.sub, expiresAt };
    }
    const s = await prismaAuthStore.findPatientSession(claims.sid, claims.sub, now);
    if (!s) throw errors.unauthorized("Your session has ended. Please log in again.");
    return { kind: "patient", id: claims.sub, expiresAt };
};

/** Staff may watch a clinic they work at (any role). Same rules (and 404s) as the REST API. */
export const assertStaffAtClinic = async (userId: string, clinicId: string, now = new Date()) => {
    if (!/^[a-z0-9]{20,40}$/i.test(clinicId)) throw errors.notFound("Clinic");
    const facts = await prismaClinicAccessStore.loadFacts(clinicId, userId);
    return decideClinicAccess(facts, {}, "GET", now);
};
