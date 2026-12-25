import { Router } from "express";
import {
    requireClinicAccess,
    requireClinicRole,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./doctors.controller.js";
import {
    AddExceptionBody,
    DoctorParams,
    ExceptionParams,
    ListDoctorsQuery,
    ListExceptionsQuery,
    ReplaceScheduleBody,
    UpdateDoctorBody,
} from "./doctors.validation.js";

/**
 * Doctors of a clinic.                               mounted at /api/clinics/:clinicId/doctors
 * Reading: any staff of the clinic (reception needs the doctor list). Changing: clinic admin only.
 *
 *   GET    /                                      doctors + weekly OPD schedule
 *   GET    /:doctorId                             one doctor + schedule + upcoming leave days
 *   PATCH  /:doctorId                             profile, fee, token cap, consult time      (admin)
 *   GET    /:doctorId/schedule                    weekly OPD schedule
 *   PUT    /:doctorId/schedule                    replace the whole week                     (admin)
 *   GET    /:doctorId/exceptions?from&to          leave days / custom hours
 *   POST   /:doctorId/exceptions                  add a leave day or custom hours            (admin)
 *   DELETE /:doctorId/exceptions/:exceptionId     remove one                                 (admin)
 */
export const doctorsRouter = Router({ mergeParams: true });

doctorsRouter.use(requireStaff, requireClinicAccess());
const adminOnly = requireClinicRole("ADMIN");

doctorsRouter.get("/", validate({ query: ListDoctorsQuery }), asyncHandler(controller.list));
doctorsRouter.get("/:doctorId", validate({ params: DoctorParams }), asyncHandler(controller.get));
doctorsRouter.patch(
    "/:doctorId",
    adminOnly,
    validate({ params: DoctorParams, body: UpdateDoctorBody }),
    asyncHandler(controller.update),
);

doctorsRouter.get(
    "/:doctorId/schedule",
    validate({ params: DoctorParams }),
    asyncHandler(controller.getSchedule),
);
doctorsRouter.put(
    "/:doctorId/schedule",
    adminOnly,
    validate({ params: DoctorParams, body: ReplaceScheduleBody }),
    asyncHandler(controller.replaceSchedule),
);

doctorsRouter.get(
    "/:doctorId/exceptions",
    validate({ params: DoctorParams, query: ListExceptionsQuery }),
    asyncHandler(controller.listExceptions),
);
doctorsRouter.post(
    "/:doctorId/exceptions",
    adminOnly,
    validate({ params: DoctorParams, body: AddExceptionBody }),
    asyncHandler(controller.addException),
);
doctorsRouter.delete(
    "/:doctorId/exceptions/:exceptionId",
    adminOnly,
    validate({ params: ExceptionParams }),
    asyncHandler(controller.deleteException),
);
