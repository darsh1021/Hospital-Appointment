import { z } from "zod";
import { FORM_FIELD_LIMITS } from "./form-fields.rules.js";

/** Request bodies / params for custom registration fields. */

const FieldTypeSchema = z.enum([
    "TEXT",
    "TEXTAREA",
    "NUMBER",
    "DATE",
    "BOOLEAN",
    "SELECT",
    "MULTI_SELECT",
]);
const options = z
    .array(z.string().trim().min(1).max(FORM_FIELD_LIMITS.options.length))
    .max(FORM_FIELD_LIMITS.options.max);

export const FieldParams = z.object({ fieldId: z.string().trim().min(10).max(40) });
export type FieldParamsInput = z.infer<typeof FieldParams>;

export const ListFieldsQuery = z.object({ includeInactive: z.enum(["true", "false"]).optional() });

export const CreateFieldBody = z.object({
    /** What the patient sees: "Blood group". */
    label: z.string().trim().min(2, "Enter a label").max(60),
    /** Where answers are stored ("blood_group"). Leave out to derive it from the label. Can't change later. */
    key: z.string().trim().toLowerCase().max(40).optional(),
    type: FieldTypeSchema,
    required: z.boolean().optional(),
    /** Choices for SELECT / MULTI_SELECT (2–50). Not allowed for other types. */
    options: options.optional(),
    /** Position in the form; lower comes first. Default: after the existing fields. */
    sortOrder: z.number().int().min(0).max(1000).optional(),
});
export type CreateFieldInput = z.infer<typeof CreateFieldBody>;

/** key and type can't change: answers already saved under the key would stop making sense. */
export const UpdateFieldBody = z
    .object({
        label: z.string().trim().min(2).max(60).optional(),
        required: z.boolean().optional(),
        options: options.optional(),
        sortOrder: z.number().int().min(0).max(1000).optional(),
        /** false = hide from the form (answers already saved are kept). */
        isActive: z.boolean().optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["label"],
    });
export type UpdateFieldInput = z.infer<typeof UpdateFieldBody>;
