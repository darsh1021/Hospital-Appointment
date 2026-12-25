import { Router } from "express";
import type { SmsSender } from "../integrations/sms.js";
import { createPatientAuthRouter } from "../modules/auth/patient/patient-auth.routes.js";
import { platformAuthRouter } from "../modules/auth/platform/platform-auth.routes.js";
import { createStaffAuthRouter } from "../modules/auth/staff/staff-auth.routes.js";
import { clinicRouter, organizationClinicsRouter } from "../modules/clinics/clinics.routes.js";
import { sessionsRouter, tokensRouter } from "../modules/bookings/bookings.routes.js";
import { doctorsRouter } from "../modules/doctors/doctors.routes.js";
import { formFieldsRouter } from "../modules/form-fields/form-fields.routes.js";
import {
    patientTokensRouter,
    publicClinicRouter,
} from "../modules/online-booking/online-booking.routes.js";
import { organizationRouter } from "../modules/organizations/organizations.routes.js";
import { patientsRouter } from "../modules/patients/patients.routes.js";
import {
    clinicReportsRouter,
    organizationReportsRouter,
} from "../modules/reports/reports.routes.js";
import { patientLiveRouter, queueRouter, trackRouter } from "../modules/queue/queue.routes.js";
import {
    platformFeaturesRouter,
    platformPlansRouter,
} from "../modules/platform/catalog/catalog.routes.js";
import { platformJobsRouter } from "../modules/platform/jobs/jobs.routes.js";
import { platformOverridesRouter } from "../modules/platform/overrides/overrides.routes.js";
import { staffRouter } from "../modules/staff/staff.routes.js";

/**
 * The whole API, mounted under /api by app.ts. Each feature module owns its routes; this file
 * only decides WHERE they live. Add a module's router here when it is built:
 *   auth ✓ → staff ✓ → clinic setup ✓ → plans & features ✓ → booking ✓ → queue ✓ → reports ✓ → payments → platform admin
 */
export type ApiDeps = {
    /** Replace the SMS sender (tests capture OTPs instead of sending them). */
    sms?: SmsSender;
    /** Override PATIENT_LOGIN_MODE (tests run both). */
    patientLoginMode?: "OTP" | "PHONE_ONLY";
};

export const createApiRouter = (deps: ApiDeps = {}) => {
    const api = Router();

    // ── Auth: three separate logins ──
    api.use("/auth/staff", createStaffAuthRouter({ sms: deps.sms }));
    api.use(
        "/auth/patient",
        createPatientAuthRouter({ sms: deps.sms, loginMode: deps.patientLoginMode }),
    );
    api.use("/platform/auth", platformAuthRouter);

    // ── Platform admin (our staff): plans, features, customer deals ──
    api.use("/platform/plans", platformPlansRouter);
    api.use("/platform/features", platformFeaturesRouter);
    api.use("/platform/jobs", platformJobsRouter);
    api.use("/platform/organizations/:organizationId", platformOverridesRouter);

    // ── Public + patients: the clinic page, booking, "my tokens" ──
    api.use("/public/clinics/:slug", publicClinicRouter);
    api.use("/patient/tokens", patientLiveRouter); // GET /:tokenId/live
    api.use("/patient/tokens", patientTokensRouter);
    api.use("/public/track", trackRouter);

    // ── Organization-scoped (owner / org admin) ──
    api.use("/organizations/:organizationId/clinics", organizationClinicsRouter);
    api.use("/organizations/:organizationId/reports", organizationReportsRouter);
    api.use("/organizations/:organizationId", organizationRouter); // after /clinics, like /clinics/:clinicId

    // ── Clinic-scoped (every route checks the caller's access to :clinicId) ──
    api.use("/clinics/:clinicId/staff", staffRouter);
    api.use("/clinics/:clinicId/doctors", doctorsRouter);
    api.use("/clinics/:clinicId/form-fields", formFieldsRouter);
    api.use("/clinics/:clinicId/sessions", sessionsRouter);
    api.use("/clinics/:clinicId/tokens", tokensRouter);
    api.use("/clinics/:clinicId/patients", patientsRouter);
    api.use("/clinics/:clinicId/reports", clinicReportsRouter);
    api.use("/clinics/:clinicId/queue/sessions/:sessionId", queueRouter);
    api.use("/clinics/:clinicId", clinicRouter); // last: its "/" must not shadow the paths above

    return api;
};
