import { Router } from "express";
import {
    loginAccountRateLimit,
    loginRateLimit,
    requirePlatform,
    validate,
} from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import * as controller from "./platform-auth.controller.js";
import { PlatformLoginBody } from "./platform-auth.validation.js";

/**
 * Platform staff auth: super admin / finance / support.           mounted at /api/platform/auth
 *
 *   POST /login     { email, password }
 *   POST /refresh   (refresh cookie)
 *   POST /logout    (refresh cookie)
 *   GET  /me        (Bearer)
 */
export const platformAuthRouter = Router();

platformAuthRouter.post(
    "/login",
    loginRateLimit(),
    loginAccountRateLimit(),
    validate({ body: PlatformLoginBody }),
    asyncHandler(controller.login),
);
platformAuthRouter.post("/refresh", asyncHandler(controller.refresh));
platformAuthRouter.post("/logout", asyncHandler(controller.logout));
platformAuthRouter.get("/me", requirePlatform, asyncHandler(controller.me));
