import type { FormField, Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import { errors } from "../../utils/errors.js";
import { type Actor, recordAudit } from "../audit/audit.service.js";
import {
    FORM_FIELD_LIMITS,
    type FieldDef,
    RESERVED_KEYS,
    cleanOptions,
    isValidKey,
    keyFromLabel,
    needsOptions,
} from "./form-fields.rules.js";
import type { CreateFieldInput, UpdateFieldInput } from "./form-fields.validation.js";

/**
 * Custom registration fields: the clinic admin adds extra questions to the booking form
 * (address, blood group, referred by…). Name and mobile are always asked and aren't fields here.
 * Removing a field only hides it: answers patients already gave stay in Patient.customData.
 */

const toFieldView = (f: FormField) => ({
    id: f.id,
    key: f.key,
    label: f.label,
    type: f.type,
    required: f.required,
    options: (f.options as string[] | null) ?? null,
    sortOrder: f.sortOrder,
    isActive: f.isActive,
});

const audit = (
    a: ClinicAccess,
    actor: Actor,
    action: string,
    entityId: string,
    diff?: Prisma.InputJsonValue,
) =>
    recordAudit({
        clinicId: a.clinicId,
        actorUserId: actor.userId,
        action,
        entityType: "FormField",
        entityId,
        diff,
        ip: actor.ip,
    });

const loadField = async (a: ClinicAccess, fieldId: string) => {
    const f = await prisma.formField.findFirst({ where: { id: fieldId, clinicId: a.clinicId } });
    if (!f) throw errors.notFound("Form field");
    return f;
};

/** Options must suit the type: required (2+) for SELECT / MULTI_SELECT, not allowed otherwise. */
const checkOptions = (type: FormField["type"], options: string[] | undefined) => {
    if (!needsOptions(type)) {
        if (options?.length)
            throw errors.validation({
                options: "Only SELECT and MULTI_SELECT fields have options",
            });
        return null;
    }
    const cleaned = cleanOptions(options ?? []);
    if (cleaned.length < FORM_FIELD_LIMITS.options.min) {
        throw errors.validation({
            options: `Give at least ${FORM_FIELD_LIMITS.options.min} different options`,
        });
    }
    return cleaned;
};

/** The active fields as the booking module needs them (also used by checkAnswers). */
export const activeFieldDefs = async (clinicId: string): Promise<FieldDef[]> =>
    (
        await prisma.formField.findMany({
            where: { clinicId, isActive: true },
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        })
    ).map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        options: f.options as string[] | null,
    }));

export const listFields = async (a: ClinicAccess, includeInactive: boolean) => {
    const fields = await prisma.formField.findMany({
        where: {
            clinicId: a.clinicId,
            ...(includeInactive && a.roles.includes("ADMIN") ? {} : { isActive: true }),
        },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
    return { fields: fields.map(toFieldView), builtIn: ["name", "phone"] };
};

export const createField = async (a: ClinicAccess, actor: Actor, input: CreateFieldInput) => {
    const active = await prisma.formField.count({
        where: { clinicId: a.clinicId, isActive: true },
    });
    if (active >= FORM_FIELD_LIMITS.perClinic) {
        throw errors.conflict(
            `A clinic can have at most ${FORM_FIELD_LIMITS.perClinic} custom fields.`,
        );
    }

    const key = input.key ?? keyFromLabel(input.label);
    if (!isValidKey(key)) {
        throw errors.validation({
            key: RESERVED_KEYS.has(key)
                ? `"${key}" is already part of every form`
                : "Use 2–40 lowercase letters, digits and _ starting with a letter",
        });
    }
    const options = checkOptions(input.type, input.options);

    const taken = await prisma.formField.findUnique({
        where: { clinicId_key: { clinicId: a.clinicId, key } },
    });
    if (taken) {
        throw errors.conflict(
            taken.isActive
                ? `A field with the key "${key}" already exists.`
                : `A removed field used the key "${key}". Restore it instead (PATCH isActive: true), or pick another key.`,
            { fieldId: taken.id },
        );
    }

    const last = await prisma.formField.findFirst({
        where: { clinicId: a.clinicId },
        orderBy: { sortOrder: "desc" },
        select: { sortOrder: true },
    });
    const field = await prisma.formField.create({
        data: {
            clinicId: a.clinicId,
            key,
            label: input.label,
            type: input.type,
            required: input.required ?? false,
            options: options ?? undefined,
            sortOrder: input.sortOrder ?? (last ? last.sortOrder + 10 : 10),
        },
    });
    await audit(a, actor, "form_field.create", field.id, { key, type: input.type });
    return { field: toFieldView(field) };
};

export const updateField = async (
    a: ClinicAccess,
    actor: Actor,
    fieldId: string,
    input: UpdateFieldInput,
) => {
    const current = await loadField(a, fieldId);
    if (input.isActive === true && !current.isActive) {
        const active = await prisma.formField.count({
            where: { clinicId: a.clinicId, isActive: true },
        });
        if (active >= FORM_FIELD_LIMITS.perClinic) {
            throw errors.conflict(
                `A clinic can have at most ${FORM_FIELD_LIMITS.perClinic} custom fields.`,
            );
        }
    }
    const data: Prisma.FormFieldUpdateInput = {};
    if (input.label !== undefined) data.label = input.label;
    if (input.required !== undefined) data.required = input.required;
    if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.options !== undefined)
        data.options = checkOptions(current.type, input.options) ?? undefined;

    const field = await prisma.formField.update({ where: { id: fieldId }, data });
    await audit(a, actor, "form_field.update", fieldId, input as Prisma.InputJsonValue);
    return { field: toFieldView(field) };
};

/** "Delete" = hide. Answers already saved under this key are kept. */
export const removeField = async (a: ClinicAccess, actor: Actor, fieldId: string) => {
    await loadField(a, fieldId);
    await prisma.formField.update({ where: { id: fieldId }, data: { isActive: false } });
    await audit(a, actor, "form_field.remove", fieldId);
};
