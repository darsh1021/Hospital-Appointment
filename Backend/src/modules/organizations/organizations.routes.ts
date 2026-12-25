import { Router } from "express";
import { requireOrganizationAccess, requireStaff, validate } from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./organizations.controller.js";
import { ReplacePayoutBody, UpdateOrganizationBody } from "./organizations.validation.js";

/**
 * The organization (the owner's business).          mounted at /api/organizations/:organizationId
 *
 *   GET   /                  details, plan, payout account (masked)         (owner / org admin)
 *   PATCH /                  name, billing email/phone, GSTIN               (owner / org admin)
 *   GET   /payout-account    where patient payments go (masked)             (owner / org admin)
 *   PUT   /payout-account    set / replace it: { password, payout }         (OWNER only)
 *
 * Clinics of the organization: /api/organizations/:organizationId/clinics (clinics module).
 */
export const organizationRouter = Router({ mergeParams: true });

const orgAdmins = requireOrganizationAccess({ orgRoles: ["OWNER", "ADMIN"] });
const ownerOnly = requireOrganizationAccess({ orgRoles: ["OWNER"] });

organizationRouter.get("/", requireStaff, orgAdmins, asyncHandler(controller.get));
organizationRouter.patch(
    "/",
    requireStaff,
    orgAdmins,
    validate({ body: UpdateOrganizationBody }),
    asyncHandler(controller.update),
);
organizationRouter.get(
    "/payout-account",
    requireStaff,
    orgAdmins,
    asyncHandler(controller.getPayout),
);
organizationRouter.put(
    "/payout-account",
    requireStaff,
    ownerOnly,
    validate({ body: ReplacePayoutBody }),
    asyncHandler(controller.replacePayout),
);
