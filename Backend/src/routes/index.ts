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

/** Where each module router is mounted (read by the OpenAPI generator). */
export type ApiMount = { path: string; router: Router };
export const API_MOUNTS = Symbol.for("clinic-queue.apiMounts");

export const createApiRouter = (deps: ApiDeps = {}) => {
    const api = Router();
    const mounts: ApiMount[] = [];
    const mount = (path: string, router: Router) => {
        mounts.push({ path, router });
        api.use(path, router);
    };
    (api as Router & { [API_MOUNTS]?: ApiMount[] })[API_MOUNTS] = mounts;

    // ── Auth: three separate logins ──
    mount("/auth/staff", createStaffAuthRouter({ sms: deps.sms }));
    mount(
        "/auth/patient",
        createPatientAuthRouter({ sms: deps.sms, loginMode: deps.patientLoginMode }),
    );
    mount("/platform/auth", platformAuthRouter);

    // ── Platform admin (our staff): plans, features, customer deals ──
    mount("/platform/plans", platformPlansRouter);
    mount("/platform/features", platformFeaturesRouter);
    mount("/platform/jobs", platformJobsRouter);
    mount("/platform/organizations/:organizationId", platformOverridesRouter);

    // ── Public + patients: the clinic page, booking, "my tokens" ──
    mount("/public/clinics/:slug", publicClinicRouter);
    mount("/patient/tokens", patientLiveRouter); // GET /:tokenId/live
    mount("/patient/tokens", patientTokensRouter);
    mount("/public/track", trackRouter);

    // ── Organization-scoped (owner / org admin) ──
    mount("/organizations/:organizationId/clinics", organizationClinicsRouter);
    mount("/organizations/:organizationId/reports", organizationReportsRouter);
    mount("/organizations/:organizationId", organizationRouter); // after /clinics, like /clinics/:clinicId

    // ── Clinic-scoped (every route checks the caller's access to :clinicId) ──
    mount("/clinics/:clinicId/staff", staffRouter);
    mount("/clinics/:clinicId/doctors", doctorsRouter);
    mount("/clinics/:clinicId/form-fields", formFieldsRouter);
    mount("/clinics/:clinicId/sessions", sessionsRouter);
    mount("/clinics/:clinicId/tokens", tokensRouter);
    mount("/clinics/:clinicId/patients", patientsRouter);
    mount("/clinics/:clinicId/reports", clinicReportsRouter);
    mount("/clinics/:clinicId/queue/sessions/:sessionId", queueRouter);
    mount("/clinics/:clinicId", clinicRouter); // last: its "/" must not shadow the paths above

    return api;
};
