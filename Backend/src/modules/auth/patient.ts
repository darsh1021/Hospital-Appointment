import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import {
    otpVerifyRateLimit,
    publicRateLimit,
    requirePatient,
    validate,
} from "../../middleware/index.js";
import { type SmsSender, smsSender } from "../../services/sms.js";
import { AppError, errors } from "../../utils/errors.js";
import { asyncHandler, noContent, ok } from "../../utils/http.js";
import {
    OTP_POLICY,
    checkOtpRateLimit,
    generateOtp,
    hashOtp,
    otpExpiry,
    verifyOtpHash,
} from "../../utils/otp.js";
import { maskPhone, normalizeIndianMobile } from "../../utils/phone.js";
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
 * Patient login with a one-time code by SMS. No passwords: patients only give a mobile number.
 *   POST /api/auth/patient/otp/request  { phone }                 → { challengeId, expiresInSec, … }
 *   POST /api/auth/patient/otp/verify   { challengeId, code }     → access token (+ refresh cookie)
 *   POST /api/auth/patient/refresh      (refresh cookie)
 *   POST /api/auth/patient/logout       (refresh cookie)
 *   GET  /api/auth/patient/me           (Bearer)                  → account + family profiles per clinic
 *
 * Security rules (see utils/otp.ts): codes are stored only as an HMAC, expire in 5 minutes,
 * allow 5 wrong tries, a newer code cancels older ones, and sending is rate-limited per phone
 * and per IP (so nobody can SMS-bomb a number or run up our SMS bill).
 */
export const createPatientAuthRouter = (deps: { sms: SmsSender } = { sms: smsSender() }) => {
    const router = Router();

    const RequestBody = z.object({
        phone: z.string().trim().min(1, "Enter your mobile number").max(25),
    });

    // Request a one-time code by SMS. Rate-limited per phone and per IP.
    router.post(
        "/otp/request",
        publicRateLimit(),
        validate({ body: RequestBody }),
        asyncHandler(async (req, res) => {
            const phone = normalizeIndianMobile((req.body as z.infer<typeof RequestBody>).phone);
            if (!phone)
                throw errors.validation({ phone: "Enter a valid 10-digit Indian mobile number." });

            const now = new Date();
            const ip = req.ip ?? null;
            const [recentForPhone, recentForIp] = await Promise.all([
                prisma.otpChallenge.findMany({
                    where: {
                        phone,
                        purpose: "LOGIN",
                        createdAt: {
                            gt: new Date(now.getTime() - OTP_POLICY.perPhone.windowSec * 1000),
                        },
                    },
                    select: { createdAt: true },
                }),
                ip
                    ? prisma.otpChallenge.findMany({
                          where: {
                              ip,
                              createdAt: {
                                  gt: new Date(now.getTime() - OTP_POLICY.perIp.windowSec * 1000),
                              },
                          },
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
                await deps.sms.send({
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

            ok(res, {
                challengeId: challenge.id,
                phone: maskPhone(phone),
                expiresInSec: OTP_POLICY.ttlSec,
                resendAfterSec: OTP_POLICY.resendCooldownSec,
            });
        }),
    );

    const VerifyBody = z.object({
        challengeId: z.string().trim().min(1).max(40),
        code: z
            .string()
            .trim()
            .regex(/^\d{6}$/, "Enter the 6-digit code"),
    });

    // Verify a one-time code and log in. Returns an access token and sets a refresh cookie.
    router.post(
        "/otp/verify",
        otpVerifyRateLimit(),
        validate({ body: VerifyBody }),
        asyncHandler(async (req, res) => {
            const { challengeId, code } = req.body as z.infer<typeof VerifyBody>;
            const now = new Date();
            const expired = () =>
                new AppError(
                    400,
                    "OTP_EXPIRED",
                    "This code has expired or was already used. Request a new one.",
                );

            // Count the attempt first (atomically), then check the code. Parallel guesses can't
            // exceed maxAttempts because the update only matches while attempts < maxAttempts.
            const challenge = await prisma.otpChallenge.findUnique({ where: { id: challengeId } });
            if (
                !challenge ||
                challenge.purpose !== "LOGIN" ||
                challenge.consumedAt ||
                challenge.expiresAt <= now
            ) {
                throw expired();
            }
            const counted = await prisma.otpChallenge.updateMany({
                where: {
                    id: challenge.id,
                    consumedAt: null,
                    attempts: { lt: challenge.maxAttempts },
                },
                data: { attempts: { increment: 1 } },
            });
            if (counted.count !== 1) throw expired();

            if (
                !verifyOtpHash(code, challenge.phone, "LOGIN", env.OTP_PEPPER, challenge.codeHash)
            ) {
                const attemptsLeft = Math.max(0, challenge.maxAttempts - challenge.attempts - 1);
                if (attemptsLeft === 0) {
                    await prisma.otpChallenge.updateMany({
                        where: { id: challenge.id, consumedAt: null },
                        data: { consumedAt: now },
                    });
                    throw expired();
                }
                throw new AppError(400, "OTP_INVALID", "That code is not correct.", {
                    attemptsLeft,
                });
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

            const session = await issueSession("patient", account.id, clientMeta(req));
            ok(res, {
                ...sessionResponse(res, "patient", session),
                account: { id: account.id, phone: account.phone, isNew: !existing },
            });
        }),
    );

    // Refresh an access token using a refresh cookie. Returns a new access token and sets a new refresh cookie.
    router.post(
        "/refresh",
        asyncHandler(async (req, res) => {
            try {
                const session = await rotateSession(
                    "patient",
                    readRefreshCookie(req, "patient"),
                    clientMeta(req),
                );
                ok(res, sessionResponse(res, "patient", session));
            } catch (e) {
                clearRefreshCookie(res, "patient");
                throw e;
            }
        }),
    );

    // Log out by revoking the refresh token. Clears the refresh cookie.
    router.post(
        "/logout",
        asyncHandler(async (req, res) => {
            await revokeByRefreshToken("patient", readRefreshCookie(req, "patient"));
            clearRefreshCookie(res, "patient");
            noContent(res);
        }),
    );

    // Get the logged-in patient's account and family profiles per clinic. Requires a valid access token.
    router.get(
        "/me",
        requirePatient,
        asyncHandler(async (req, res) => {
            const account = await prisma.patientAccount.findUniqueOrThrow({
                where: { id: req.auth!.id },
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
            ok(res, {
                account: { id: account.id, phone: account.phone, verifiedAt: account.verifiedAt },
                profiles: account.patients.map((p) => ({
                    patientId: p.id,
                    name: p.name,
                    gender: p.gender,
                    clinic: p.clinic,
                })),
            });
        }),
    );

    return router;
};
