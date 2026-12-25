import { Router } from "express";
import {
    requireClinicAccess,
    requireOrganizationAccess,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./clinics.controller.js";
import { CreateClinicBody, UpdateClinicBody } from "./clinics.validation.js";

/**
 * One clinic.                                                   mounted at /api/clinics/:clinicId
 *   GET   /     details, booking rules, and what the caller may do here   (any staff of the clinic)
 *   PATCH /     edit details / booking rules                              (clinic admin)
 */
export const clinicRouter = Router({ mergeParams: true });

clinicRouter.get("/", requireStaff, requireClinicAccess(), asyncHandler(controller.get));
clinicRouter.patch(
    "/",
    requireStaff,
    requireClinicAccess({ roles: ["ADMIN"] }),
    validate({ body: UpdateClinicBody }),
    asyncHandler(controller.update),
);

/**
 * An organization's clinics.                     mounted at /api/organizations/:organizationId/clinics
 *   GET   /     all clinics (incl. disabled) + plan limit                 (organization owner / admin)
 *   POST  /     add a clinic (plan's clinic limit enforced)               (organization owner / admin)
 */
export const organizationClinicsRouter = Router({ mergeParams: true });

organizationClinicsRouter.use(
    requireStaff,
    requireOrganizationAccess({ orgRoles: ["OWNER", "ADMIN"] }),
);
organizationClinicsRouter.get("/", asyncHandler(controller.listForOrganization));
organizationClinicsRouter.post(
    "/",
    validate({ body: CreateClinicBody }),
    asyncHandler(controller.create),
);
