/**
 * The app's middleware, wired to the real database. Routes import from here:
 *   import { requireStaff, requireClinicAccess, validate } from "../middleware/index.js";
 * Tests build their own instances with createAuth / createClinicAccess and fake stores.
 */
import { createAuth } from "./auth.js";
import { prismaAuthStore } from "./authStore.js";
import { createClinicAccess } from "./clinicAccess.js";
import { prismaClinicAccessStore } from "./clinicAccessStore.js";

export const {
    requireStaff,
    requireStaffAllowPasswordChange,
    requirePatient,
    optionalPatient,
    requirePlatform,
    requirePlatformRole,
} = createAuth(prismaAuthStore);
export const { requireClinicAccess } = createClinicAccess(prismaClinicAccessStore);
export { requireClinicRole } from "./clinicAccess.js";

export { requireOrganizationAccess } from "./organizationAccess.js";
export { requireFeature } from "./requireFeature.js";
export { validate } from "./validate.js";
export {
    apiRateLimit,
    loginAccountRateLimit,
    loginRateLimit,
    phoneLoginRateLimit,
    otpVerifyRateLimit,
    publicRateLimit,
    signupRateLimit,
} from "./rateLimit.js";
export { notFound, errorHandler } from "./errorHandler.js";
export { requestContext } from "./requestContext.js";
export { corsPolicy, securityHeaders } from "./security.js";
