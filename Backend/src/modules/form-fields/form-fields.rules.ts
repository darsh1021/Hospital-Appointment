import type { FieldType } from "../../../generated/prisma/client.js";
import { slugify } from "../../utils/slug.js";
import { isLocalDate } from "../../utils/time.js";

/**
 * Pure rules for custom registration fields (no database): key naming, allowed options, and
 * checking a patient's answers. The booking module calls checkAnswers() before saving
 * Patient.customData, so the same rules apply to online booking and the reception desk.
 */

export const FORM_FIELD_LIMITS = {
    perClinic: 30,
    options: { min: 2, max: 50, length: 60 },
    text: 200,
    textarea: 2000,
} as const;

/** Built into every booking form; a custom field can't reuse these keys. */
export const RESERVED_KEYS = new Set([
    "name",
    "phone",
    "mobile",
    "gender",
    "dob",
    "date_of_birth",
    "age",
]);

export const needsOptions = (type: FieldType) => type === "SELECT" || type === "MULTI_SELECT";

/** "Blood group" → "blood_group". Keys are stable: answers are stored under them. */
export const keyFromLabel = (label: string): string => {
    const k = slugify(label).replace(/-/g, "_").slice(0, 40).replace(/_+$/, "");
    return /^[a-z]/.test(k) ? k : `field_${k}`.replace(/_+$/, "");
};

export const isValidKey = (key: string) =>
    /^[a-z][a-z0-9_]{1,39}$/.test(key) && !RESERVED_KEYS.has(key);

/** Trim, drop empties and duplicates (case-insensitive), keep the order the admin typed. */
export const cleanOptions = (options: string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const o of options.map((x) => x.trim()).filter(Boolean)) {
        const k = o.toLowerCase();
        if (!seen.has(k)) {
            seen.add(k);
            out.push(o);
        }
    }
    return out;
};

export type FieldDef = {
    key: string;
    label: string;
    type: FieldType;
    required: boolean;
    options: string[] | null;
};

/**
 * Check answers against the clinic's active fields. Returns the cleaned answers (unknown keys
 * dropped, text trimmed) and a { key: message } map of problems (empty = valid).
 */
export const checkAnswers = (
    fields: FieldDef[],
    answers: Record<string, unknown> | null | undefined,
): { value: Record<string, unknown>; problems: Record<string, string> } => {
    const value: Record<string, unknown> = {};
    const problems: Record<string, string> = {};
    const input = answers ?? {};

    for (const f of fields) {
        let v = input[f.key];
        if (typeof v === "string") v = v.trim();
        const empty =
            v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
        if (empty) {
            if (f.required) problems[f.key] = `${f.label} is required`;
            continue;
        }
        const options = f.options ?? [];
        switch (f.type) {
            case "TEXT":
            case "TEXTAREA": {
                const max = f.type === "TEXT" ? FORM_FIELD_LIMITS.text : FORM_FIELD_LIMITS.textarea;
                if (typeof v !== "string") problems[f.key] = `${f.label} must be text`;
                else if (v.length > max)
                    problems[f.key] = `${f.label} is too long (max ${max} characters)`;
                else value[f.key] = v;
                break;
            }
            case "NUMBER": {
                const n = typeof v === "string" ? Number(v) : v;
                if (typeof n !== "number" || !Number.isFinite(n))
                    problems[f.key] = `${f.label} must be a number`;
                else value[f.key] = n;
                break;
            }
            case "DATE":
                if (typeof v !== "string" || !isLocalDate(v))
                    problems[f.key] = `${f.label} must be a date (YYYY-MM-DD)`;
                else value[f.key] = v;
                break;
            case "BOOLEAN":
                if (typeof v !== "boolean") problems[f.key] = `${f.label} must be yes or no`;
                else value[f.key] = v;
                break;
            case "SELECT":
                if (typeof v !== "string" || !options.includes(v)) {
                    problems[f.key] = `${f.label} must be one of: ${options.join(", ")}`;
                } else value[f.key] = v;
                break;
            case "MULTI_SELECT":
                if (
                    !Array.isArray(v) ||
                    v.some((x) => typeof x !== "string" || !options.includes(x))
                ) {
                    problems[f.key] = `${f.label}: choose from ${options.join(", ")}`;
                } else value[f.key] = [...new Set(v as string[])];
                break;
        }
    }
    return { value, problems };
};
