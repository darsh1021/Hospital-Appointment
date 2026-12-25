import { Router } from "express";
import { requirePlatform, requirePlatformRole, validate } from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import * as controller from "./overrides.controller.js";
import { OrganizationParams, PutOverrideBody } from "./overrides.validation.js";

/**
 * One customer's plan, as our staff see it.       mounted at /api/platform/organizations/:organizationId
 *
 *   GET    /entitlements   effective limits + features, usage, and any custom deal (any platform role)
 *   PUT    /override       set / replace the custom deal                             (super admin)
 *   DELETE /override       remove it: back to the plan                               (super admin)
 */
export const platformOverridesRouter = Router({ mergeParams: true });

platformOverridesRouter.use(requirePlatform);
platformOverridesRouter.get(
    "/entitlements",
    validate({ params: OrganizationParams }),
    asyncHandler(controller.getEntitlements),
);
platformOverridesRouter.put(
    "/override",
    requirePlatformRole(),
    validate({ params: OrganizationParams, body: PutOverrideBody }),
    asyncHandler(controller.putOverride),
);
platformOverridesRouter.delete(
    "/override",
    requirePlatformRole(),
    validate({ params: OrganizationParams }),
    asyncHandler(controller.deleteOverride),
);
