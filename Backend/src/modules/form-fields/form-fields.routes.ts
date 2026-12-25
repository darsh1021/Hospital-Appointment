import { Router } from "express";
import {
    requireClinicAccess,
    requireClinicRole,
    requireFeature,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./form-fields.controller.js";
import {
    CreateFieldBody,
    FieldParams,
    ListFieldsQuery,
    UpdateFieldBody,
} from "./form-fields.validation.js";

/**
 * Custom registration fields.                    mounted at /api/clinics/:clinicId/form-fields
 * Reading: any staff of the clinic (reception fills the same form). Changing: clinic admin only.
 *
 *   GET    /             the clinic's fields in form order (?includeInactive=true for admins)
 *   POST   /             add a field                                   (admin)
 *   PATCH  /:fieldId     change label, required, options, order, or restore it   (admin)
 *   DELETE /:fieldId     hide it (saved answers are kept)               (admin)
 *
 * POST / PATCH need the CUSTOM_FORM_FIELDS plan feature (403 FEATURE_NOT_IN_PLAN otherwise).
 */
export const formFieldsRouter = Router({ mergeParams: true });

formFieldsRouter.use(requireStaff, requireClinicAccess());
const adminOnly = requireClinicRole("ADMIN");
/** Adding or editing fields is a plan feature; hiding them always works (so downgrades never get stuck). */
const inPlan = requireFeature("CUSTOM_FORM_FIELDS");

formFieldsRouter.get("/", validate({ query: ListFieldsQuery }), asyncHandler(controller.list));
formFieldsRouter.post(
    "/",
    adminOnly,
    inPlan,
    validate({ body: CreateFieldBody }),
    asyncHandler(controller.create),
);
formFieldsRouter.patch(
    "/:fieldId",
    adminOnly,
    inPlan,
    validate({ params: FieldParams, body: UpdateFieldBody }),
    asyncHandler(controller.update),
);
formFieldsRouter.delete(
    "/:fieldId",
    adminOnly,
    validate({ params: FieldParams }),
    asyncHandler(controller.remove),
);
