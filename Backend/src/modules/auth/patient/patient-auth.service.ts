import { prisma } from "../../../config/db.js";
import { env } from "../../../config/env.js";
import type { SmsSender } from "../../../integrations/sms.js";
import { AppError, errors } from "../../../utils/errors.js";
import {
    OTP_POLICY,
    checkOtpRateLimit,
    generateOtp,
    hashOtp,
    otpExpiry,
    verifyOtpHash,
} from "../../../utils/otp.js";
import { maskPhone, normalizeIndianMobile } from "../../../utils/phone.js";
import { type ClientMeta, issueSession } from "../session.service.js";
import type { OtpRequestInput, OtpVerifyInput } from "./patient-auth.validation.js";

/**
 * Patient login with a one-time code by SMS. No passwords: patients only give a mobile number.
 * The first successful verification creates the account (sign-up and login are the same flow).
 *
 * Security rules (see utils/otp.ts): codes are stored only as an HMAC, expire in 5 minutes,
 * allow 5 wrong tries, a newer code cancels older ones, and sending is rate-limited per phone
 * and per IP (so nobody can SMS-bomb a number or run up our SMS bill).
 *
 * Built by a factory so the SMS sender can be swapped (real provider, console, or a test inbox).
 */
export type PatientLoginMode = "OTP" | "PHONE_ONLY";

export const createPatientAuthService = (
    sms: SmsSender,
    loginMode: PatientLoginMode = env.PATIENT_LOGIN_MODE,
) => {
    const expired = () =>
        new AppError(
            400,
            "OTP_EXPIRED",
            "This code has expired or was already used. Request a new one.",
        );

    /** Send a login code. Returns the challenge id the app sends back with the code. */
    const requestOtp = async (input: OtpRequestInput, ip: string | null) => {
        const phone = normalizeIndianMobile(input.phone);
        if (!phone)
            throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });

        const now = new Date();
        const since = (sec: number) => new Date(now.getTime() - sec * 1000);
        const [recentForPhone, recentForIp] = await Promise.all([
            prisma.otpChallenge.findMany({
                where: {
                    phone,
                    purpose: "LOGIN",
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
            const msg =
                limit.reason === "COOLDOWN"
                    ? `Please wait ${limit.retryAfterSec} seconds before asking for another code.`
                    : "Too many codes requested. Please try again later.";
            throw errors.rateLimited(limit.retryAfterSec, msg);
        }

        const code = generateOtp();
        const challenge = await prisma.$transaction(async (tx) => {
            // Only the newest code works: cancel any older unused ones for this phone.
            await tx.otpChallenge.updateMany({
                where: { phone, purpose: "LOGIN", consumedAt: null },
                data: { consumedAt: now },
            });
            return tx.otpChallenge.create({
                data: {
                    phone,
                    purpose: "LOGIN",
                    codeHash: hashOtp(code, phone, "LOGIN", env.OTP_PEPPER),
                    maxAttempts: OTP_POLICY.maxAttempts,
                    expiresAt: otpExpiry(now),
                    ip,
                },
            });
        });

        try {
            await sms.send({
                to: phone,
                template: "OTP",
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

        return {
            challengeId: challenge.id,
            phone: maskPhone(phone),
            expiresInSec: OTP_POLICY.ttlSec,
            resendAfterSec: OTP_POLICY.resendCooldownSec,
        };
    };

    /** Check the code; on success create the account if needed and open a session. */
    const verifyOtp = async (input: OtpVerifyInput, meta: ClientMeta) => {
        const now = new Date();
        const challenge = await prisma.otpChallenge.findUnique({
            where: { id: input.challengeId },
        });
        if (
            !challenge ||
            challenge.purpose !== "LOGIN" ||
            challenge.consumedAt ||
            challenge.expiresAt <= now
        ) {
            throw expired();
        }

        // Count the attempt first (atomically), then check the code. Parallel guesses can't
        // exceed maxAttempts because the update only matches while attempts < maxAttempts.
        const counted = await prisma.otpChallenge.updateMany({
            where: { id: challenge.id, consumedAt: null, attempts: { lt: challenge.maxAttempts } },
            data: { attempts: { increment: 1 } },
        });
        if (counted.count !== 1) throw expired();

        if (
            !verifyOtpHash(input.code, challenge.phone, "LOGIN", env.OTP_PEPPER, challenge.codeHash)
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

        // Correct code: consume it exactly once (a second, simultaneous verify gets "expired").
        const consumed = await prisma.otpChallenge.updateMany({
            where: { id: challenge.id, consumedAt: null },
            data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw expired();

        // First login creates the account; reception may have created it earlier without a verified phone.
        const existing = await prisma.patientAccount.findUnique({
            where: { phone: challenge.phone },
        });
        const account = await prisma.patientAccount.upsert({
            where: { phone: challenge.phone },
            create: { phone: challenge.phone, verifiedAt: now },
            update: existing?.verifiedAt ? {} : { verifiedAt: now },
        });

        const session = await issueSession("patient", account.id, meta);
        return { session, account: { id: account.id, phone: account.phone, isNew: !existing } };
    };

    /** The account and its family profiles at each clinic. */
    const getMe = async (accountId: string) => {
        const account = await prisma.patientAccount.findUniqueOrThrow({
            where: { id: accountId },
            select: {
                id: true,
                phone: true,
                verifiedAt: true,
                patients: {
                    where: { deletedAt: null },
                    orderBy: { createdAt: "asc" },
                    select: {
                        id: true,
                        name: true,
                        gender: true,
                        clinic: { select: { id: true, name: true, slug: true } },
                    },
                },
            },
        });
        return {
            account: { id: account.id, phone: account.phone, verifiedAt: account.verifiedAt },
            profiles: account.patients.map((p) => ({
                patientId: p.id,
                name: p.name,
                gender: p.gender,
                clinic: p.clinic,
            })),
        };
    };

    /**
     * TEMPORARY (PATIENT_LOGIN_MODE=PHONE_ONLY): log in with a mobile number alone, no SMS code.
     * The number is NOT verified: the account stays unverified (verifiedAt = null) and is verified
     * the first time its owner logs in with OTP once OTP is switched on. See docs/TODO.md.
     */
    const phoneLogin = async (input: OtpRequestInput, meta: ClientMeta) => {
        if (loginMode !== "PHONE_ONLY") {
            throw new AppError(403, "FORBIDDEN", "Log in with the code we send by SMS.", {
                loginMode,
            });
        }
        const phone = normalizeIndianMobile(input.phone);
        if (!phone)
            throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });
        const existing = await prisma.patientAccount.findUnique({ where: { phone } });
        const account = existing ?? (await prisma.patientAccount.create({ data: { phone } }));
        const session = await issueSession("patient", account.id, meta);
        return {
            session,
            account: {
                id: account.id,
                phone: account.phone,
                isNew: !existing,
                verified: !!account.verifiedAt,
            },
        };
    };

    /** Which login the app should show: the OTP screen, or just the mobile number. */
    const config = () => ({
        loginMode,
        otp:
            loginMode === "OTP"
                ? {
                      length: 6,
                      expiresInSec: OTP_POLICY.ttlSec,
                      resendAfterSec: OTP_POLICY.resendCooldownSec,
                  }
                : null,
    });

    return { requestOtp, verifyOtp, getMe, phoneLogin, config };
};

export type PatientAuthService = ReturnType<typeof createPatientAuthService>;
