import { Router } from "express";
import { type SmsSender, smsSender } from "../../../integrations/sms.js";
import {
    otpVerifyRateLimit,
    publicRateLimit,
    requirePatient,
    validate,
} from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import { createPatientAuthController } from "./patient-auth.controller.js";
import { createPatientAuthService } from "./patient-auth.service.js";
import { OtpRequestBody, OtpVerifyBody } from "./patient-auth.validation.js";

/**
 * Patient auth: phone OTP, no passwords.                          mounted at /api/auth/patient
 *
 *   POST /otp/request   { phone }                → { challengeId, expiresInSec, resendAfterSec }
 *   POST /otp/verify    { challengeId, code }    → access token + refresh cookie (first time: creates the account)
 *   POST /refresh       (refresh cookie)
 *   POST /logout        (refresh cookie)
 *   GET  /me            (Bearer)                 → account + family profiles per clinic
 *
 * A factory, so tests can pass an SMS sender that captures the code instead of sending it.
 */
export const createPatientAuthRouter = (deps: { sms: SmsSender } = { sms: smsSender() }) => {
    const controller = createPatientAuthController(createPatientAuthService(deps.sms));
    const router = Router();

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
