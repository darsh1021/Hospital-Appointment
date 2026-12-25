import { Router } from "express";
import { requireClinicAccess, requireStaff, validate } from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./patients.controller.js";
import { PatientParams, SearchPatientsQuery } from "./patients.validation.js";

/**
 * Patients of a clinic (reception finds repeat visitors).   mounted at /api/clinics/:clinicId/patients
 *   GET /?search=           by name, phone digits or file number
 *   GET /:patientId         profile, form answers and visit history
 */
export const patientsRouter = Router({ mergeParams: true });

patientsRouter.use(requireStaff, requireClinicAccess());
patientsRouter.get("/", validate({ query: SearchPatientsQuery }), asyncHandler(controller.search));
patientsRouter.get(
    "/:patientId",
    validate({ params: PatientParams }),
    asyncHandler(controller.get),
);
