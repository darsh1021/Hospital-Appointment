import { Router } from "express";
import { requirePlatform, requirePlatformRole, validate } from "../../../middleware/index.js";
import { asyncHandler } from "../../../utils/http.js";
import * as controller from "./catalog.controller.js";
import {
    AddPriceBody,
    CreateFeatureBody,
    CreatePlanBody,
    FeatureParams,
    PlanParams,
    UpdateFeatureBody,
    UpdatePlanBody,
} from "./catalog.validation.js";

/**
 * The product catalogue, for our own staff. Reading: any platform role. Changing: SUPER_ADMIN.
 *
 * Plans                                                     mounted at /api/platform/plans
 *   GET   /                      all plans: limits, features, prices, number of customers
 *   GET   /:planId               one plan
 *   POST  /                      create a plan                               (super admin)
 *   PATCH /:planId               edit limits / features / text / visibility  (super admin)
 *   POST  /:planId/prices        new price for new buyers (old one retired)  (super admin)
 *
 * Features                                                  mounted at /api/platform/features
 *   GET   /                      the catalogue, and which plans include each feature
 *   POST  /                      add a feature                               (super admin)
 *   PATCH /:key                  rename / describe / switch off for everyone (super admin)
 */
const superAdmin = requirePlatformRole(); // no extra roles: only SUPER_ADMIN passes

export const platformPlansRouter = Router();
platformPlansRouter.use(requirePlatform);
platformPlansRouter.get("/", asyncHandler(controller.listPlans));
platformPlansRouter.get(
    "/:planId",
    validate({ params: PlanParams }),
    asyncHandler(controller.getPlan),
);
platformPlansRouter.post(
    "/",
    superAdmin,
    validate({ body: CreatePlanBody }),
    asyncHandler(controller.createPlan),
);
platformPlansRouter.patch(
    "/:planId",
    superAdmin,
    validate({ params: PlanParams, body: UpdatePlanBody }),
    asyncHandler(controller.updatePlan),
);
platformPlansRouter.post(
    "/:planId/prices",
    superAdmin,
    validate({ params: PlanParams, body: AddPriceBody }),
    asyncHandler(controller.addPrice),
);

export const platformFeaturesRouter = Router();
platformFeaturesRouter.use(requirePlatform);
platformFeaturesRouter.get("/", asyncHandler(controller.listFeatures));
platformFeaturesRouter.post(
    "/",
    superAdmin,
    validate({ body: CreateFeatureBody }),
    asyncHandler(controller.createFeature),
);
platformFeaturesRouter.patch(
    "/:key",
    superAdmin,
    validate({ params: FeatureParams, body: UpdateFeatureBody }),
    asyncHandler(controller.updateFeature),
);
