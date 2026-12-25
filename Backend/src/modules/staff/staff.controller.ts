import type { Request, Response } from "express";
import { created, ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./staff.service.js";
import type {
    AddStaffInput,
    ResetPasswordInput,
    StaffUserParamsInput,
    UpdateStaffInput,
    WorkingHoursInput,
} from "./staff.validation.js";

/**
 * HTTP layer for clinic staff management. requireClinicAccess has already checked that the caller
 * may manage this clinic; req.clinicAccess says which clinic and with what rights.
 */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });
const userIdParam = (req: Request) => (req.valid!.params as StaffUserParamsInput).userId;

export const list = async (req: Request, res: Response) => {
    ok(res, await service.listStaff(req.clinicAccess!));
};

export const add = async (req: Request, res: Response) => {
    const result = await service.addStaff(req.clinicAccess!, actor(req), req.body as AddStaffInput);
    res.setHeader("Cache-Control", "no-store"); // the response may contain a temporary password
    created(res, result);
};

export const update = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateStaff(
            req.clinicAccess!,
            actor(req),
            userIdParam(req),
            req.body as UpdateStaffInput,
        ),
    );
};

export const resetPassword = async (req: Request, res: Response) => {
    const result = await service.resetStaffPassword(
        req.clinicAccess!,
        actor(req),
        userIdParam(req),
        req.body as ResetPasswordInput,
    );
    res.setHeader("Cache-Control", "no-store");
    ok(res, result);
};

export const getWorkingHours = async (req: Request, res: Response) => {
    ok(res, await service.getWorkingHours(req.clinicAccess!, userIdParam(req)));
};

export const replaceWorkingHours = async (req: Request, res: Response) => {
    ok(
        res,
        await service.replaceWorkingHours(
            req.clinicAccess!,
            actor(req),
            userIdParam(req),
            req.body as WorkingHoursInput,
        ),
    );
};
