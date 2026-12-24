import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import {
    loginAccountRateLimit,
    loginRateLimit,
    requirePlatform,
    validate,
} from "../../middleware/index.js";
import {
    MAX_PASSWORD_LENGTH,
    hashPassword,
    needsRehash,
    verifyPassword,
} from "../../utils/crypto.js";
import { AppError } from "../../utils/errors.js";
import { asyncHandler, noContent, ok } from "../../utils/http.js";
import {
    clearRefreshCookie,
    clientMeta,
    issueSession,
    readRefreshCookie,
    revokeByRefreshToken,
    rotateSession,
    sessionResponse,
} from "./sessions.js";

/**
 * Login for OUR staff (PlatformUser): a separate door from the clinic app, with its own JWT secret
 * and shorter sessions (8 hours).
 *   POST /api/platform/auth/login     { email, password }
 *   POST /api/platform/auth/refresh   (refresh cookie)
 *   POST /api/platform/auth/logout    (refresh cookie)
 *   GET  /api/platform/auth/me        (Bearer)
 *
 * Two-factor login (authenticator app) is planned for later; the PlatformUser table already has
 * the totpSecret / twoFactorEnabled columns for it.
 */
export const platformAuthRouter = Router();

const WRONG_LOGIN = () => new AppError(401, "INVALID_CREDENTIALS", "Wrong email or password.");

/** Same timing whether or not the email exists (see staff.ts). */
let dummyHash: Promise<string> | null = null;
const burnPasswordCheck = async (password: string) => {
    dummyHash ??= hashPassword("not-a-real-password-placeholder");
    await verifyPassword(password, await dummyHash);
};

const publicUser = (u: { id: string; name: string; email: string; role: string }) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
});

const LoginBody = z.object({
    email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
    password: z.string().min(1, "Enter your password").max(MAX_PASSWORD_LENGTH),
});

platformAuthRouter.post(
    "/login",
    loginRateLimit(),
    loginAccountRateLimit(),
    validate({ body: LoginBody }),
    asyncHandler(async (req, res) => {
        const { email, password } = req.body as z.infer<typeof LoginBody>;
        const now = new Date();
        const user = await prisma.platformUser.findUnique({ where: { email } });
        if (!user) {
            await burnPasswordCheck(password);
            throw WRONG_LOGIN();
        }
        if (!(await verifyPassword(password, user.passwordHash)) || !user.isActive)
            throw WRONG_LOGIN();

        await prisma.platformUser.update({
            where: { id: user.id },
            data: {
                lastLoginAt: now,
                ...(needsRehash(user.passwordHash)
                    ? { passwordHash: await hashPassword(password) }
                    : {}),
            },
        });
        // Our staff can see every customer's business data: keep a record of each login.
        await prisma.auditLog.create({
            data: {
                actorPlatformUserId: user.id,
                action: "platform.login",
                entityType: "PlatformUser",
                entityId: user.id,
                ip: req.ip,
            },
        });

        const session = await issueSession("platform", user.id, clientMeta(req), now);
        ok(res, { ...sessionResponse(res, "platform", session), user: publicUser(user) });
    }),
);

platformAuthRouter.post(
    "/refresh",
    asyncHandler(async (req, res) => {
        try {
            const session = await rotateSession(
                "platform",
                readRefreshCookie(req, "platform"),
                clientMeta(req),
            );
            ok(res, sessionResponse(res, "platform", session));
        } catch (e) {
            clearRefreshCookie(res, "platform");
            throw e;
        }
    }),
);

platformAuthRouter.post(
    "/logout",
    asyncHandler(async (req, res) => {
        await revokeByRefreshToken("platform", readRefreshCookie(req, "platform"));
        clearRefreshCookie(res, "platform");
        noContent(res);
    }),
);

platformAuthRouter.get(
    "/me",
    requirePlatform,
    asyncHandler(async (req, res) => {
        const user = await prisma.platformUser.findUniqueOrThrow({ where: { id: req.auth!.id } });
        ok(res, { user: publicUser(user) });
    }),
);
