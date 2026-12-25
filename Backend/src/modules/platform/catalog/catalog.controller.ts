import type { Request, Response } from "express";
import { created, ok } from "../../../utils/http.js";
import * as service from "./catalog.service.js";
import type {
    AddPriceInput,
    CreateFeatureInput,
    CreatePlanInput,
    FeatureParamsInput,
    PlanParamsInput,
    UpdateFeatureInput,
    UpdatePlanInput,
} from "./catalog.validation.js";

/** HTTP layer for the super admin's plans, prices and features. */

export const actorOf = (req: Request): service.PlatformActor => ({
    platformUserId: req.auth!.id,
    ip: req.ip,
});
const planId = (req: Request) => (req.valid!.params as PlanParamsInput).planId;
const featureKey = (req: Request) => (req.valid!.params as FeatureParamsInput).key;

export const listPlans = async (_req: Request, res: Response) => {
    ok(res, await service.listPlans());
};

export const getPlan = async (req: Request, res: Response) => {
    ok(res, await service.getPlan(planId(req)));
};

export const createPlan = async (req: Request, res: Response) => {
    created(res, await service.createPlan(actorOf(req), req.body as CreatePlanInput));
};

export const updatePlan = async (req: Request, res: Response) => {
    ok(res, await service.updatePlan(actorOf(req), planId(req), req.body as UpdatePlanInput));
};

export const addPrice = async (req: Request, res: Response) => {
    created(res, await service.addPrice(actorOf(req), planId(req), req.body as AddPriceInput));
};

export const listFeatures = async (_req: Request, res: Response) => {
    ok(res, await service.listFeatures());
};

export const createFeature = async (req: Request, res: Response) => {
    created(res, await service.createFeature(actorOf(req), req.body as CreateFeatureInput));
};

export const updateFeature = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateFeature(actorOf(req), featureKey(req), req.body as UpdateFeatureInput),
    );
};
