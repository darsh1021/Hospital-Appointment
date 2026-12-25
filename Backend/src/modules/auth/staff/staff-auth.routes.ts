import { Router } from "express";
import { type SmsSender, smsSender } from "../../../integrations/sms.js";
import {
    loginAccountRateLimit,
    loginRateLimit,
    otpVerifyRateLimit,
    publicRateLimit,
    requireStaffAllowPasswordChange,
    signupRateLimit,
    validate,
} from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import * as controller from "./staff-auth.controller.js";
import { createPasswordResetService } from "./password-reset.service.js";
import {
    ChangePasswordBody,
    ForgotPasswordBody,
    LoginBody,
    ResetWithCodeBody,
    SignupBody,
} from "./staff-auth.validation.js";

/**
 * Staff auth: clinic owners, doctors and receptionists.            mounted at /api/auth/staff
 *
 *   POST /signup       { name, email, password, organizationName, clinic }  new owner + 14-day trial
 *   POST /login        { identifier: email or mobile, password }
 *   POST /refresh      (refresh cookie)                     new access token, rotated cookie
 *   POST /logout       (refresh cookie)                     ends this session
 *   POST /logout-all   (Bearer)                             ends every other session
 *   GET  /me           (Bearer)                             profile + clinics to switch between
 *   POST /password     (Bearer) { currentPassword, newPassword }   also clears a temporary password
 *
 *   POST /password/forgot   { identifier }                          code by SMS to the account's mobile
 *   POST /password/reset    { challengeId, code, newPassword }       new password, logged out everywhere
 *
 * /me, /password and /logout-all also work for someone still on a temporary password.
 */
export const createStaffAuthRouter = (deps: { sms?: SmsSender } = {}) => {
    const staffAuthRouter = Router();

    staffAuthRouter.post(
        "/signup",
        signupRateLimit(),
        validate({ body: SignupBody }),
        asyncHandler(controller.signup),
    );
    staffAuthRouter.post(
        "/login",
        loginRateLimit(),
        loginAccountRateLimit(),
        validate({ body: LoginBody }),
        asyncHandler(controller.login),
    );
    staffAuthRouter.post("/refresh", asyncHandler(controller.refresh));
    staffAuthRouter.post("/logout", asyncHandler(controller.logout));
    staffAuthRouter.post(
        "/logout-all",
        requireStaffAllowPasswordChange,
        asyncHandler(controller.logoutAll),
    );
    staffAuthRouter.get("/me", requireStaffAllowPasswordChange, asyncHandler(controller.me));
    staffAuthRouter.post(
        "/password",
        requireStaffAllowPasswordChange,
        validate({ body: ChangePasswordBody }),
        asyncHandler(controller.changePassword),
    );

    const reset = controller.createPasswordResetController(
        createPasswordResetService(deps.sms ?? smsSender()),
    );
    staffAuthRouter.post(
        "/password/forgot",
        publicRateLimit(),
        validate({ body: ForgotPasswordBody }),
        asyncHandler(reset.forgot),
    );
    staffAuthRouter.post(
        "/password/reset",
        otpVerifyRateLimit(),
        validate({ body: ResetWithCodeBody }),
        asyncHandler(reset.reset),
    );

    return staffAuthRouter;
};
