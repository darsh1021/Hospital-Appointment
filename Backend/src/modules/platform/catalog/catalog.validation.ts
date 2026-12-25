import { z } from "zod";
import { LIMIT_KEYS, type LimitKey } from "../../entitlements/entitlements.rules.js";

/** Request bodies for the super admin's plan / price / feature catalogue. */

/** A limit: a whole number ≥ 0, or null = unlimited. */
const limitValue = z.number().int().min(0).max(1_000_000).nullable();

/** { maxStaff: 5, maxTokensPerDayPerClinic: 100, maxClinics: null } (only the keys given change) */
export const LimitsSchema = z
    .object(
        Object.fromEntries(LIMIT_KEYS.map((k) => [k, limitValue.optional()])) as Record<
            LimitKey,
            z.ZodOptional<typeof limitValue>
        >,
    )
    .strict();
export type LimitsInput = z.infer<typeof LimitsSchema>;

export const FeatureKey = z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9_]{2,49}$/, "Feature keys look like CUSTOM_FORM_FIELDS");
const featureKeys = z.array(FeatureKey).max(100);

const Interval = z.enum(["MONTHLY", "YEARLY"]);
/** Price before GST, in paise (50000 = ₹500). Up to ₹10 lakh. */
const amountPaise = z.number().int().min(0).max(10_00_000_00);

export const PlanParams = z.object({ planId: z.string().trim().min(10).max(40) });
export type PlanParamsInput = z.infer<typeof PlanParams>;

export const CreatePlanBody = z.object({
    /** Stable id used at sign-up ("starter", "clinic-pro"). Can't change later. */
    code: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Use 2–40 lowercase letters, digits and dashes"),
    name: z.string().trim().min(2).max(60),
    description: z.string().trim().max(500).optional(),
    /** Pricing-page bullet points (display only). */
    highlights: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    /** The switches the app checks. Must exist in the feature catalogue. */
    featureKeys: featureKeys.optional(),
    limits: LimitsSchema.optional(),
    smsCreditsMonthly: z.number().int().min(0).max(1_000_000).optional(),
    isPublic: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
    prices: z
        .array(z.object({ interval: Interval, amountPaise }))
        .max(2)
        .refine(
            (p) => new Set(p.map((x) => x.interval)).size === p.length,
            "One price per interval",
        )
        .optional(),
});
export type CreatePlanInput = z.infer<typeof CreatePlanBody>;

export const UpdatePlanBody = z
    .object({
        name: z.string().trim().min(2).max(60).optional(),
        description: z.string().trim().max(500).nullable().optional(),
        highlights: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
        /** Replaces the whole list of switches. */
        featureKeys: featureKeys.optional(),
        /** Only the given limits change; null = unlimited. */
        limits: LimitsSchema.optional(),
        smsCreditsMonthly: z.number().int().min(0).max(1_000_000).optional(),
        /** false = hidden from the pricing page and from new sign-ups (current customers keep it). */
        isPublic: z.boolean().optional(),
        sortOrder: z.number().int().min(0).max(1000).optional(),
        /** false = retired: no new customers at all. */
        isActive: z.boolean().optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["name"],
    });
export type UpdatePlanInput = z.infer<typeof UpdatePlanBody>;

/** A new price. The current price for that interval stops being sold; existing customers keep theirs. */
export const AddPriceBody = z.object({ interval: Interval, amountPaise });
export type AddPriceInput = z.infer<typeof AddPriceBody>;

// ── Feature catalogue ────────────────────────────────────────────────────────

export const FeatureParams = z.object({ key: FeatureKey });
export type FeatureParamsInput = z.infer<typeof FeatureParams>;

export const CreateFeatureBody = z.object({
    key: FeatureKey,
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(300).optional(),
    category: z.string().trim().max(40).optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
});
export type CreateFeatureInput = z.infer<typeof CreateFeatureBody>;

export const UpdateFeatureBody = z
    .object({
        name: z.string().trim().min(2).max(80).optional(),
        description: z.string().trim().max(300).nullable().optional(),
        category: z.string().trim().max(40).nullable().optional(),
        sortOrder: z.number().int().min(0).max(1000).optional(),
        /** false = switched off for EVERY customer, whatever their plan (kill switch). */
        isActive: z.boolean().optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["name"],
    });
export type UpdateFeatureInput = z.infer<typeof UpdateFeatureBody>;
