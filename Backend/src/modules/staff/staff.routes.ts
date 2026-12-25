import { Router } from "express";
import { requireClinicAccess, requireStaff, validate } from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./staff.controller.js";
import {
    AddStaffBody,
    ResetPasswordBody,
    StaffUserParams,
    UpdateStaffBody,
    WorkingHoursBody,
} from "./staff.validation.js";

/**
 * Clinic staff management (owner / org admin / clinic ADMIN).   mounted at /api/clinics/:clinicId/staff
 *
 *   GET   /                           list staff + organization admins
 *   POST  /                           add a doctor / receptionist / admin (temporary password)
 *   PATCH /:userId                    change roles, or remove / restore access
 *   POST  /:userId/reset-password     new temporary password, logs them out everywhere
 *   GET   /:userId/working-hours      weekly duty hours at this clinic
 *   PUT   /:userId/working-hours      replace the weekly duty hours
 */
export const staffRouter = Router({ mergeParams: true });

staffRouter.use(requireStaff, requireClinicAccess({ roles: ["ADMIN"] }));

staffRouter.get("/", asyncHandler(controller.list));
staffRouter.post("/", validate({ body: AddStaffBody }), asyncHandler(controller.add));
staffRouter.patch(
    "/:userId",
    validate({ params: StaffUserParams, body: UpdateStaffBody }),
    asyncHandler(controller.update),
);
staffRouter.post(
    "/:userId/reset-password",
    validate({ params: StaffUserParams, body: ResetPasswordBody }),
    asyncHandler(controller.resetPassword),
);
staffRouter.get(
    "/:userId/working-hours",
    validate({ params: StaffUserParams }),
    asyncHandler(controller.getWorkingHours),
);
staffRouter.put(
    "/:userId/working-hours",
    validate({ params: StaffUserParams, body: WorkingHoursBody }),
    asyncHandler(controller.replaceWorkingHours),
);
