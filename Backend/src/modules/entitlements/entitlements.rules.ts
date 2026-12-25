/**
 * What a customer gets: pure rules, no database.
 *
 *   effective = plan limits + plan features
 *             + this organization's override (if not expired)
 *             − features switched off in the catalogue
 *
 * The super admin edits plans, the feature catalogue and overrides; code only reads the result.
 */

/** Numeric limits a plan can set. null = unlimited. */
export const LIMIT_KEYS = [
    "maxClinics",
    "maxStaff",
    "maxDoctors",
    "maxTokensPerDayPerClinic",
    "maxAdvanceBookingDays",
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
export type Limits = Record<LimitKey, number | null>;

/** Human wording for limit errors and screens. */
export const LIMIT_LABELS: Record<LimitKey, string> = {
    maxClinics: "clinics",
    maxStaff: "staff members (including the owner)",
    maxDoctors: "doctors",
    maxTokensPerDayPerClinic: "tokens per day per clinic",
    maxAdvanceBookingDays: "days of advance booking",
};

/**
 * Feature keys the code knows how to check. The catalogue (Feature table) holds their names and
 * descriptions; plans switch them on via Plan.featureKeys.
 */
export const FEATURES = {
    CUSTOM_FORM_FIELDS: "CUSTOM_FORM_FIELDS",
    ONLINE_PAYMENTS: "ONLINE_PAYMENTS",
    SMS_ALERTS: "SMS_ALERTS",
    WHATSAPP_ALERTS: "WHATSAPP_ALERTS",
    TV_DISPLAY: "TV_DISPLAY",
    ADVANCED_REPORTS: "ADVANCED_REPORTS",
} as const;
export type FeatureKey = (typeof FEATURES)[keyof typeof FEATURES];

export type PlanLike = { code: string; name: string; featureKeys: string[] } & Limits;

export type OverrideLike = {
    limits: unknown; // JSON from the database
    addFeatureKeys: string[];
    removeFeatureKeys: string[];
    reason: string;
    expiresAt: Date | null;
};

export type Entitlements = {
    plan: { code: string; name: string } | null;
    limits: Limits;
    features: string[];
    override: { reason: string; expiresAt: Date | null } | null;
};

/** No plan at all: nothing is allowed (the subscription check blocks writes too). */
const NOTHING: Limits = {
    maxClinics: 0,
    maxStaff: 0,
    maxDoctors: 0,
    maxTokensPerDayPerClinic: 0,
    maxAdvanceBookingDays: 0,
};

export const isOverrideActive = (o: OverrideLike | null, now: Date) =>
    !!o && (!o.expiresAt || o.expiresAt > now);

/** Read override limits safely: only known keys, only numbers ≥ 0 or null. */
export const overrideLimits = (raw: unknown): Partial<Limits> => {
    const out: Partial<Limits> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const key of LIMIT_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
        const v = (raw as Record<string, unknown>)[key];
        if (v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0)) out[key] = v;
    }
    return out;
};

export const computeEntitlements = (input: {
    plan: PlanLike | null;
    override: OverrideLike | null;
    /** Keys of catalogue features that are switched on (Feature.isActive). */
    activeFeatureKeys: string[];
    now: Date;
}): Entitlements => {
    const { plan, now } = input;
    const override = isOverrideActive(input.override, now) ? input.override! : null;

    const limits: Limits = plan
        ? {
              maxClinics: plan.maxClinics,
              maxStaff: plan.maxStaff,
              maxDoctors: plan.maxDoctors,
              maxTokensPerDayPerClinic: plan.maxTokensPerDayPerClinic,
              maxAdvanceBookingDays: plan.maxAdvanceBookingDays,
          }
        : { ...NOTHING };
    if (override) Object.assign(limits, overrideLimits(override.limits));

    const features = new Set(plan?.featureKeys ?? []);
    for (const k of override?.addFeatureKeys ?? []) features.add(k);
    for (const k of override?.removeFeatureKeys ?? []) features.delete(k);
    const active = new Set(input.activeFeatureKeys);

    return {
        plan: plan ? { code: plan.code, name: plan.name } : null,
        limits,
        features: [...features].filter((k) => active.has(k)).sort(),
        override: override ? { reason: override.reason, expiresAt: override.expiresAt } : null,
    };
};

/** Would adding `adding` more stay within the limit? */
export const withinLimit = (limit: number | null, used: number, adding = 1) =>
    limit === null || used + adding <= limit;

/**
 * How many days ahead patients can actually book: the owner's clinic setting, never more than
 * the plan allows (so a plan downgrade takes effect at once, without touching clinic settings).
 */
export const effectiveAdvanceDays = (clinicSetting: number, planLimit: number | null) =>
    planLimit === null ? clinicSetting : Math.min(clinicSetting, planLimit);
