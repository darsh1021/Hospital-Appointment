import type { Request, Response } from "express";
import { JOBS, type JobName } from "../../../jobs/jobs.js";
import { jobStatuses, runJob } from "../../../jobs/scheduler.js";
import { errors } from "../../../utils/errors.js";
import { ok } from "../../../utils/http.js";
import { recordAudit } from "../../audit/audit.service.js";

/** HTTP layer for the background jobs (super admin). */

export const list = async (_req: Request, res: Response) => {
    ok(res, { jobs: jobStatuses() });
};

export const run = async (req: Request, res: Response) => {
    const name = (req.valid!.params as { name: JobName }).name;
    const result = await runJob(name);
    if (!result) throw errors.conflict("This job is already running.");
    await recordAudit({
        actorPlatformUserId: req.auth!.id,
        action: "platform.job.run",
        entityType: "Job",
        entityId: name,
        ip: req.ip,
    });
    ok(res, { job: name, ...result });
};

export const jobNames = Object.keys(JOBS) as [JobName, ...JobName[]];
