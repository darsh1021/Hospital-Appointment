import { Router } from "express";
import {
    requireClinicAccess,
    requireClinicRole,
    requireOrganizationAccess,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./reports.controller.js";
import { DayQuery, RangeQuery } from "./reports.validation.js";

/**
 * Dashboards and reports of one clinic.                 mounted at /api/clinics/:clinicId/reports
 *
 *   GET /summary?from&to     owner / clinic admin: patients, revenue, growth, per doctor, per day
 *   GET /today               reception (and admin): today's desk, money taken, unpaid tokens
 *   GET /my-day?date         doctor: my sessions, done / waiting, my times, last 7 days
 *   GET /peak-hours?from&to  owner / admin, ADVANCED_REPORTS plan feature: busiest days and hours
 *   GET /export.csv?from&to  owner / admin, ADVANCED_REPORTS: every token as a spreadsheet (≤ 92 days)
 *
 * Every range is clipped to the owner's history window (dashboardHistoryDays).
 */
export const clinicReportsRouter = Router({ mergeParams: true });

clinicReportsRouter.use(requireStaff, requireClinicAccess());
const admin = requireClinicRole("ADMIN");

clinicReportsRouter.get(
    "/summary",
    admin,
    validate({ query: RangeQuery }),
    asyncHandler(controller.clinicSummary),
);
clinicReportsRouter.get(
    "/today",
    requireClinicRole("RECEPTIONIST", "ADMIN"),
    asyncHandler(controller.receptionToday),
);
clinicReportsRouter.get(
    "/my-day",
    requireClinicRole("DOCTOR"),
    validate({ query: DayQuery }),
    asyncHandler(controller.doctorDay),
);
clinicReportsRouter.get(
    "/peak-hours",
    admin,
    validate({ query: RangeQuery }),
    asyncHandler(controller.peakHours),
);
clinicReportsRouter.get(
    "/export.csv",
    admin,
    validate({ query: RangeQuery }),
    asyncHandler(controller.exportCsv),
);

/**
 * The owner's view of every clinic.          mounted at /api/organizations/:organizationId/reports
 *   GET /summary?from&to     totals, each clinic side by side, combined day-by-day
 */
export const organizationReportsRouter = Router({ mergeParams: true });

organizationReportsRouter.get(
    "/summary",
    requireStaff,
    requireOrganizationAccess({ orgRoles: ["OWNER", "ADMIN"] }),
    validate({ query: RangeQuery }),
    asyncHandler(controller.organizationSummary),
);
