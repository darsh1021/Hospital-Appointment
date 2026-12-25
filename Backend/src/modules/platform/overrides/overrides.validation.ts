import { z } from "zod";
import { FeatureKey, LimitsSchema } from "../catalog/catalog.validation.js";

/** A custom deal for one customer, on top of their plan. */

export const OrganizationParams = z.object({ organizationId: z.string().trim().min(10).max(40) });
export type OrganizationParamsInput = z.infer<typeof OrganizationParams>;

export const PutOverrideBody = z
    .object({
        /** Only the limits given here differ from the plan (null = unlimited). */
        limits: LimitsSchema.optional(),
        /** Extra features this customer gets. */
        addFeatureKeys: z.array(FeatureKey).max(100).optional(),
        /** Plan features this customer does NOT get. */
        removeFeatureKeys: z.array(FeatureKey).max(100).optional(),
        /** Why (shown to our staff, kept in the audit log): "Launch offer", "Ticket #812". */
        reason: z.string().trim().min(3, "Give a reason").max(200),
        /** When the deal ends (ISO date-time). Omit = until removed. */
        expiresAt: z.string().datetime({ offset: true }).optional(),
    })
    .refine(
        (b) =>
            (b.limits && Object.keys(b.limits).length) ||
            b.addFeatureKeys?.length ||
            b.removeFeatureKeys?.length,
        { message: "Change at least one limit or feature", path: ["limits"] },
    )
    .refine((b) => !b.expiresAt || new Date(b.expiresAt) > new Date(), {
        message: "expiresAt must be in the future",
        path: ["expiresAt"],
    });
export type PutOverrideInput = z.infer<typeof PutOverrideBody>;
