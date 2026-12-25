import { randomUUID } from "node:crypto";
import { prisma } from "../../../config/db.js";
import { env, isProd } from "../../../config/env.js";
import type { SmsSender } from "../../../integrations/sms.js";
import { hashPassword } from "../../../utils/crypto.js";
import { AppError, errors } from "../../../utils/errors.js";
import {
    OTP_POLICY,
    checkOtpRateLimit,
    generateOtp,
    hashOtp,
    otpExpiry,
    verifyOtpHash,
} from "../../../utils/otp.js";
import { normalizeIndianMobile } from "../../../utils/phone.js";
import { recordAudit } from "../../audit/audit.service.js";
import { assertStrongPassword } from "../password.service.js";
import { type ClientMeta, revokeAllSessions } from "../session.service.js";

/**
 * Staff "forgot password", self-service: a 6-digit code goes by SMS to the mobile number on the
 * account; with it the person sets a new password and every device is logged out.
 *
 *  - The answer to "send me a code" is the same whether or not the account exists (nobody can use
 *    this to find out who works at a clinic).
 *  - Same protections as patient OTP: codes stored only as an HMAC, 5 minutes, 5 wrong tries,
 *    a newer code cancels older ones, per-number and per-network limits.
 *  - Accounts without a mobile number can't use it yet (email comes later); the clinic owner can
 *    still reset their password (POST /api/clinics/:id/staff/:userId/reset-password).
 */
const PURPOSE = "STAFF_PASSWORD_RESET" as const;

const SAME_ANSWER = "If an account with a mobile number matches, we've sent it a code.";

const findUser = (identifier: string) => {
    const id = identifier.trim();
    if (id.includes("@")) return prisma.user.findUnique({ where: { email: id.toLowerCase() } });
    const phone = normalizeIndianMobile(id);
    return phone ? prisma.user.findUnique({ where: { phone } }) : Promise.resolve(null);
};

export const createPasswordResetService = (sms: SmsSender) => {
    const expired = () =>
        new AppError(
            400,
            "OTP_EXPIRED",
            "This code has expired or was already used. Ask for a new one.",
        );

    /** Step 1: "I forgot my password". Always answers the same way. */
    const requestReset = async (identifier: string, ip: string | null) => {
        // A console "SMS" in production would write reset codes into the server logs.
        if (isProd && env.SMS_PROVIDER === "console") {
            throw new AppError(
                503,
                "SERVICE_UNAVAILABLE",
                "Password reset by SMS isn't available yet. Ask your clinic owner to reset your password.",
            );
        }
        const answer = (challengeId: string) => ({
            challengeId,
            message: SAME_ANSWER,
            expiresInSec: OTP_POLICY.ttlSec,
            resendAfterSec: OTP_POLICY.resendCooldownSec,
        });

        const user = await findUser(identifier);
        if (!user || !user.isActive || !user.phone)
            return answer(randomUUID().replace(/-/g, "").slice(0, 25));
        const phone = user.phone;

        const now = new Date();
        const since = (sec: number) => new Date(now.getTime() - sec * 1000);
        const [recentForPhone, recentForIp] = await Promise.all([
            prisma.otpChallenge.findMany({
                where: {
                    phone,
                    purpose: PURPOSE,
                    createdAt: { gt: since(OTP_POLICY.perPhone.windowSec) },
                },
                select: { createdAt: true },
            }),
            ip
                ? prisma.otpChallenge.findMany({
                      where: { ip, createdAt: { gt: since(OTP_POLICY.perIp.windowSec) } },
                      select: { createdAt: true },
                  })
                : Promise.resolve([]),
        ]);
        const limit = checkOtpRateLimit({
            now,
            recentForPhone: recentForPhone.map((c) => c.createdAt),
            recentForIp: recentForIp.map((c) => c.createdAt),
        });
        if (!limit.allowed) {
            throw errors.rateLimited(
                limit.retryAfterSec,
                limit.reason === "COOLDOWN"
                    ? `Please wait ${limit.retryAfterSec} seconds before asking for another code.`
                    : "Too many codes requested. Please try again later.",
            );
        }

        const code = generateOtp();
        const challenge = await prisma.$transaction(async (tx) => {
            await tx.otpChallenge.updateMany({
                where: { phone, purpose: PURPOSE, consumedAt: null },
                data: { consumedAt: now },
            });
            return tx.otpChallenge.create({
                data: {
                    phone,
                    purpose: PURPOSE,
                    codeHash: hashOtp(code, phone, PURPOSE, env.OTP_PEPPER),
                    maxAttempts: OTP_POLICY.maxAttempts,
                    expiresAt: otpExpiry(now),
                    ip,
                    payload: { userId: user.id },
                },
            });
        });
        try {
            await sms.send({
                to: phone,
                template: "PASSWORD_RESET",
                vars: { code, minutes: OTP_POLICY.ttlSec / 60 },
            });
        } catch {
            await prisma.otpChallenge.update({
                where: { id: challenge.id },
                data: { consumedAt: new Date() },
            });
            throw new AppError(
                503,
                "SERVICE_UNAVAILABLE",
                "We couldn't send the SMS. Please try again.",
            );
        }
        return answer(challenge.id);
    };

    /** Step 2: code + new password. Logs the person out everywhere. */
    const resetPassword = async (
        input: { challengeId: string; code: string; newPassword: string },
        meta: ClientMeta,
    ) => {
        assertStrongPassword(input.newPassword, "newPassword");
        const now = new Date();
        const challenge = await prisma.otpChallenge.findUnique({
            where: { id: input.challengeId },
        });
        if (
            !challenge ||
            challenge.purpose !== PURPOSE ||
            challenge.consumedAt ||
            challenge.expiresAt <= now
        ) {
            throw expired();
        }
        const counted = await prisma.otpChallenge.updateMany({
            where: { id: challenge.id, consumedAt: null, attempts: { lt: challenge.maxAttempts } },
            data: { attempts: { increment: 1 } },
        });
        if (counted.count !== 1) throw expired();

        if (
            !verifyOtpHash(input.code, challenge.phone, PURPOSE, env.OTP_PEPPER, challenge.codeHash)
        ) {
            const attemptsLeft = Math.max(0, challenge.maxAttempts - challenge.attempts - 1);
            if (attemptsLeft === 0) {
                await prisma.otpChallenge.updateMany({
                    where: { id: challenge.id, consumedAt: null },
                    data: { consumedAt: now },
                });
                throw expired();
            }
            throw new AppError(400, "OTP_INVALID", "That code is not correct.", { attemptsLeft });
        }
        const consumed = await prisma.otpChallenge.updateMany({
            where: { id: challenge.id, consumedAt: null },
            data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw expired();

        const userId = (challenge.payload as { userId?: string } | null)?.userId;
        const user = userId ? await prisma.user.findUnique({ where: { id: userId } }) : null;
        // The number must still be theirs and the account still active.
        if (!user || !user.isActive || user.phone !== challenge.phone) throw expired();

        await prisma.user.update({
            where: { id: user.id },
            data: {
                passwordHash: await hashPassword(input.newPassword),
                mustChangePassword: false,
            },
        });
        const endedSessions = await revokeAllSessions("staff", user.id, {}, now);
        await recordAudit({
            actorUserId: user.id,
            action: "staff.password.reset_self",
            entityType: "User",
            entityId: user.id,
            ip: meta.ip,
        });
        return { reset: true, endedSessions, loginWith: user.email ?? user.phone };
    };

    return { requestReset, resetPassword };
};
