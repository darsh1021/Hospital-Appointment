import { Router } from "express";
import { createPatientAuthRouter } from "./auth/patient.js";
import { platformAuthRouter } from "./auth/platform.js";
import { staffAuthRouter } from "./auth/staff.js";
import { clinicStaffRouter } from "./staff/routes.js";

/**
 * Everything under /api. Each feature module adds its router here as it is built:
 *   auth ✓ → staff ✓ → clinic setup → booking → queue → payments → reports → platform admin
 */
export const createApiRouter = (
    deps: Parameters<typeof createPatientAuthRouter>[0] = undefined,
) => {
    const api = Router();
    api.use("/auth/staff", staffAuthRouter);
    api.use("/auth/patient", createPatientAuthRouter(deps));
    api.use("/platform/auth", platformAuthRouter);
    api.use("/clinics/:clinicId/staff", clinicStaffRouter);
    return api;
};
