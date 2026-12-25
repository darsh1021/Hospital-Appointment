import type { Request, Response } from "express";
import { created, noContent, ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./doctors.service.js";
import type {
    AddExceptionInput,
    DoctorParamsInput,
    ExceptionParamsInput,
    ListExceptionsInput,
    ReplaceScheduleInput,
    UpdateDoctorInput,
} from "./doctors.validation.js";

/** HTTP layer for doctors, their OPD schedule and leave days. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });
const doctorId = (req: Request) => (req.valid!.params as DoctorParamsInput).doctorId;
const tz = (req: Request) => req.clinicAccess!.timezone;

export const list = async (req: Request, res: Response) => {
    const includeInactive =
        (req.valid?.query as { includeInactive?: string } | undefined)?.includeInactive === "true";
    ok(res, await service.listDoctors(req.clinicAccess!, includeInactive));
};

export const get = async (req: Request, res: Response) => {
    ok(res, await service.getDoctor(req.clinicAccess!, doctorId(req), tz(req)));
};

export const update = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateDoctor(
            req.clinicAccess!,
            actor(req),
            doctorId(req),
            req.body as UpdateDoctorInput,
        ),
    );
};

export const getSchedule = async (req: Request, res: Response) => {
    ok(res, await service.getSchedule(req.clinicAccess!, doctorId(req)));
};

export const replaceSchedule = async (req: Request, res: Response) => {
    ok(
        res,
        await service.replaceSchedule(
            req.clinicAccess!,
            actor(req),
            doctorId(req),
            req.body as ReplaceScheduleInput,
        ),
    );
};

export const listExceptions = async (req: Request, res: Response) => {
    ok(
        res,
        await service.listExceptions(
            req.clinicAccess!,
            doctorId(req),
            (req.valid!.query ?? {}) as ListExceptionsInput,
            tz(req),
        ),
    );
};

export const addException = async (req: Request, res: Response) => {
    created(
        res,
        await service.addException(
            req.clinicAccess!,
            actor(req),
            doctorId(req),
            req.body as AddExceptionInput,
            tz(req),
        ),
    );
};

export const deleteException = async (req: Request, res: Response) => {
    const p = req.valid!.params as ExceptionParamsInput;
    await service.deleteException(req.clinicAccess!, actor(req), p.doctorId, p.exceptionId);
    noContent(res);
};
