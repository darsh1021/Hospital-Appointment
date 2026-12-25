import type { Request, Response } from "express";
import { noContent, ok } from "../../../utils/http.js";
import { actorOf } from "../catalog/catalog.controller.js";
import * as service from "./overrides.service.js";
import type { OrganizationParamsInput, PutOverrideInput } from "./overrides.validation.js";

/** HTTP layer for one customer's effective plan and custom deal. */

const organizationId = (req: Request) =>
    (req.valid!.params as OrganizationParamsInput).organizationId;

export const getEntitlements = async (req: Request, res: Response) => {
    ok(res, await service.getOrganizationEntitlements(organizationId(req)));
};

export const putOverride = async (req: Request, res: Response) => {
    ok(
        res,
        await service.putOverride(actorOf(req), organizationId(req), req.body as PutOverrideInput),
    );
};

export const deleteOverride = async (req: Request, res: Response) => {
    await service.deleteOverride(actorOf(req), organizationId(req));
    noContent(res);
};
