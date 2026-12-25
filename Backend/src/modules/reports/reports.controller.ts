import type { Request, Response } from "express";
import { ok } from "../../utils/http.js";
import * as service from "./reports.service.js";
import type { DayInput, RangeInput } from "./reports.validation.js";

/** HTTP layer for dashboards and reports. */

const range = (req: Request) => (req.valid?.query ?? {}) as RangeInput;

export const clinicSummary = async (req: Request, res: Response) => {
    ok(res, await service.clinicSummary(req.clinicAccess!, range(req)));
};

export const organizationSummary = async (req: Request, res: Response) => {
    ok(res, await service.organizationSummary(req.organizationAccess!, range(req)));
};

export const receptionToday = async (req: Request, res: Response) => {
    ok(res, await service.receptionToday(req.clinicAccess!, req.auth!.id));
};

export const doctorDay = async (req: Request, res: Response) => {
    ok(res, await service.doctorDay(req.clinicAccess!, (req.valid?.query ?? {}) as DayInput));
};

export const peakHours = async (req: Request, res: Response) => {
    ok(res, await service.peakHours(req.clinicAccess!, range(req)));
};

export const exportCsv = async (req: Request, res: Response) => {
    const file = await service.exportTokensCsv(req.clinicAccess!, range(req));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${file.filename}"`);
    res.setHeader("Cache-Control", "no-store"); // contains patients' names and phone numbers
    res.send(file.csv);
};
