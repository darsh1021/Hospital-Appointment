import { prisma } from "../../../config/db.js";
import { AppError } from "../../../utils/errors.js";
import { recordAudit } from "../../audit/audit.service.js";
import { checkLoginPassword, upgradedHash } from "../password.service.js";
import { type ClientMeta, issueSession } from "../session.service.js";
import type { PlatformLoginInput } from "./platform-auth.validation.js";

/**
 * Login for OUR staff (PlatformUser): a separate door from the clinic app, with its own JWT
 * secret and shorter sessions (8 hours).
 *
 * Two-factor login (authenticator app) is planned for later; the PlatformUser table already has
 * the totpSecret / twoFactorEnabled columns for it.
 */

const toPublicUser = (u: { id: string; name: string; email: string; role: string }) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
});

export const login = async (input: PlatformLoginInput, meta: ClientMeta) => {
    const now = new Date();
    const user = await prisma.platformUser.findUnique({ where: { email: input.email } });
    if (!(await checkLoginPassword(input.password, user))) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Wrong email or password.");
    }

    const passwordHash = await upgradedHash(input.password, user!.passwordHash);
    await prisma.platformUser.update({
        where: { id: user!.id },
        data: { lastLoginAt: now, ...(passwordHash ? { passwordHash } : {}) },
    });
    // Our staff can see every customer's business data: keep a record of each login.
    await recordAudit({
        actorPlatformUserId: user!.id,
        action: "platform.login",
        entityType: "PlatformUser",
        entityId: user!.id,
        ip: meta.ip,
    });

    const session = await issueSession("platform", user!.id, meta, now);
    return { session, user: toPublicUser(user!) };
};

export const getMe = async (platformUserId: string) => {
    const user = await prisma.platformUser.findUniqueOrThrow({ where: { id: platformUserId } });
    return { user: toPublicUser(user) };
};
