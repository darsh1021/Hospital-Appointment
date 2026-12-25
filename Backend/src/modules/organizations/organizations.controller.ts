import type { Request, Response } from "express";
import { ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./organizations.service.js";
import type { ReplacePayoutInput, UpdateOrganizationInput } from "./organizations.validation.js";

/** HTTP layer for the organization and its payout account. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });

export const get = async (req: Request, res: Response) => {
    ok(res, await service.getOrganization(req.organizationAccess!));
};

export const update = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateOrganization(
            req.organizationAccess!,
            actor(req),
            req.body as UpdateOrganizationInput,
        ),
    );
};

export const getPayout = async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, await service.getPayoutAccount(req.organizationAccess!));
};

export const replacePayout = async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    ok(
        res,
        await service.replacePayoutAccount(
            req.organizationAccess!,
            actor(req),
            req.body as ReplacePayoutInput,
        ),
    );
};
