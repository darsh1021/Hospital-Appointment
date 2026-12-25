import type { RequestHandler } from "express";
import { assertFeature } from "../modules/entitlements/entitlements.service.js";
import type { FeatureKey } from "../modules/entitlements/entitlements.rules.js";
import { errors } from "../utils/errors.js";

/**
 * Gate a route behind a plan feature: 403 FEATURE_NOT_IN_PLAN unless the organization's plan (or
 * its override) includes it. Use after requireClinicAccess / requireOrganizationAccess:
 *   router.post("/", requireFeature("CUSTOM_FORM_FIELDS"), …)
 * Checked live on every request, so a super-admin change applies immediately.
 */
export const requireFeature =
    (key: FeatureKey): RequestHandler =>
    (req, _res, next) => {
        const organizationId =
            req.clinicAccess?.organizationId ?? req.organizationAccess?.organizationId;
        if (!organizationId) return next(errors.unauthorized());
        assertFeature(organizationId, key).then(() => next(), next);
    };
