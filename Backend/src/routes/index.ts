import { Router } from "express";
import type { SmsSender } from "../integrations/sms.js";
import { createPatientAuthRouter } from "../modules/auth/patient/patient-auth.routes.js";
import { platformAuthRouter } from "../modules/auth/platform/platform-auth.routes.js";
import { staffAuthRouter } from "../modules/auth/staff/staff-auth.routes.js";
import { staffRouter } from "../modules/staff/staff.routes.js";

/**
 * The whole API, mounted under /api by app.ts. Each feature module owns its routes; this file
 * only decides WHERE they live. Add a module's router here when it is built:
 *   auth ✓ → staff ✓ → clinic setup → booking → queue → payments → reports → platform admin
 */
export type ApiDeps = {
    /** Replace the SMS sender (tests capture OTPs instead of sending them). */
    sms?: SmsSender;
};

export const createApiRouter = (deps: ApiDeps = {}) => {
    const api = Router();

    // ── Auth: three separate logins ──
    api.use("/auth/staff", staffAuthRouter);
    api.use("/auth/patient", createPatientAuthRouter(deps.sms ? { sms: deps.sms } : undefined));
    api.use("/platform/auth", platformAuthRouter);

    // ── Clinic-scoped (every route checks the caller's access to :clinicId) ──
    api.use("/clinics/:clinicId/staff", staffRouter);

    return api;
};
