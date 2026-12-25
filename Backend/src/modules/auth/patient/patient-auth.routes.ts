import { Router } from "express";
import { env } from "../../../config/env.js";
import { type SmsSender, smsSender } from "../../../integrations/sms.js";
import {
    otpVerifyRateLimit,
    phoneLoginRateLimit,
    publicRateLimit,
    requirePatient,
    validate,
} from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import { createPatientAuthController } from "./patient-auth.controller.js";
import { type PatientLoginMode, createPatientAuthService } from "./patient-auth.service.js";
import { OtpRequestBody, OtpVerifyBody } from "./patient-auth.validation.js";

/**
 * Patient auth: phone OTP, no passwords.                          mounted at /api/auth/patient
 *
 *   GET  /config        → { loginMode: "OTP" | "PHONE_ONLY" }  which login screen to show
 *   POST /phone-login   { phone }                → access token (TEMPORARY: only when PATIENT_LOGIN_MODE=PHONE_ONLY)
 *
 *   POST /otp/request   { phone }                → { challengeId, expiresInSec, resendAfterSec }
 *   POST /otp/verify    { challengeId, code }    → access token + refresh cookie (first time: creates the account)
 *   POST /refresh       (refresh cookie)
 *   POST /logout        (refresh cookie)
 *   GET  /me            (Bearer)                 → account + family profiles per clinic
 *
 * A factory, so tests can pass an SMS sender that captures the code instead of sending it.
 */
export const createPatientAuthRouter = (
    deps: { sms?: SmsSender; loginMode?: PatientLoginMode } = {},
) => {
    const controller = createPatientAuthController(
        createPatientAuthService(deps.sms ?? smsSender(), deps.loginMode ?? env.PATIENT_LOGIN_MODE),
    );
    const router = Router();

    router.get("/config", asyncHandler(controller.config));
    router.post(
        "/phone-login",
        phoneLoginRateLimit(),
        validate({ body: OtpRequestBody }),
        asyncHandler(controller.phoneLogin),
    );

    router.post(
        "/otp/request",
        publicRateLimit(),
        validate({ body: OtpRequestBody }),
        asyncHandler(controller.requestOtp),
    );
    router.post(
        "/otp/verify",
        otpVerifyRateLimit(),
        validate({ body: OtpVerifyBody }),
        asyncHandler(controller.verifyOtp),
    );
    router.post("/refresh", asyncHandler(controller.refresh));
    router.post("/logout", asyncHandler(controller.logout));
    router.get("/me", requirePatient, asyncHandler(controller.me));

    return router;
};
