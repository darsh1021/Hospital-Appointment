import { Router } from "express";
import { z } from "zod";
import { requirePlatform, requirePlatformRole, validate } from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import * as controller from "./jobs.controller.js";

/**
 * Background jobs, for our staff.                                 mounted at /api/platform/jobs
 *   GET  /              each job: schedule, running?, last run and its result   (any platform role)
 *   POST /:name/run     run one now (auto-close-sessions, doctor-statistics,
 *                       platform-metrics, clean-up)                            (super admin)
 */
export const platformJobsRouter = Router();

platformJobsRouter.use(requirePlatform);
platformJobsRouter.get("/", asyncHandler(controller.list));
platformJobsRouter.post(
    "/:name/run",
    requirePlatformRole(),
    validate({ params: z.object({ name: z.enum(controller.jobNames) }) }),
    asyncHandler(controller.run),
);
