import type { Request, Response } from "express";
import { created, noContent, ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./form-fields.service.js";
import type {
    CreateFieldInput,
    FieldParamsInput,
    UpdateFieldInput,
} from "./form-fields.validation.js";

/** HTTP layer for custom registration fields. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });
const fieldId = (req: Request) => (req.valid!.params as FieldParamsInput).fieldId;

export const list = async (req: Request, res: Response) => {
    const includeInactive =
        (req.valid?.query as { includeInactive?: string } | undefined)?.includeInactive === "true";
    ok(res, await service.listFields(req.clinicAccess!, includeInactive));
};

export const create = async (req: Request, res: Response) => {
    created(
        res,
        await service.createField(req.clinicAccess!, actor(req), req.body as CreateFieldInput),
    );
};

export const update = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateField(
            req.clinicAccess!,
            actor(req),
            fieldId(req),
            req.body as UpdateFieldInput,
        ),
    );
};

export const remove = async (req: Request, res: Response) => {
    await service.removeField(req.clinicAccess!, actor(req), fieldId(req));
    noContent(res);
};
