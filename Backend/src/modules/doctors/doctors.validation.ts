import { z } from "zod";
import { isSingleAmount } from "../../utils/money.js";
import { shiftProblems } from "../../utils/shifts.js";
import { hhmmToMinutes, isLocalDate } from "../../utils/time.js";

/** Request bodies / params for doctors, their OPD schedule and leave days. */

const id = z.string().trim().min(10).max(40);
const hhmm = z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$|^24:00$/, "Use 24-hour HH:MM, e.g. 09:30");
const paise = z
    .number()
    .int()
    .refine(isSingleAmount, "Must be between ₹0 and ₹10,00,000 (in paise)");
const tokenCap = z.number().int().min(1).max(2000);

export const DoctorParams = z.object({ doctorId: id });
export type DoctorParamsInput = z.infer<typeof DoctorParams>;

export const ListDoctorsQuery = z.object({
    /** Admins can include doctors whose access was removed. */
    includeInactive: z.enum(["true", "false"]).optional(),
});

export const UpdateDoctorBody = z
    .object({
        displayName: z.string().trim().min(2).max(100).optional(),
        specialty: z.string().trim().min(2).max(80).optional(),
        qualification: z.string().trim().max(120).nullable().optional(),
        registrationNumber: z.string().trim().max(60).nullable().optional(),
        /** Consultation fee in paise (50000 = ₹500). */
        feePaise: paise.optional(),
        /** Token cap for each of this doctor's sessions. null = use the clinic default. */
        maxTokensPerSession: tokenCap.nullable().optional(),
        /** Typical consultation length: the starting point for waiting-time estimates. */
        defaultConsultMinutes: z.number().int().min(1).max(120).optional(),
        bio: z.string().trim().max(1000).nullable().optional(),
        photoUrl: z.string().trim().url().max(500).nullable().optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["displayName"],
    });
export type UpdateDoctorInput = z.infer<typeof UpdateDoctorBody>;

/** One OPD shift: "Monday 10:00–13:00, Morning OPD, max 40 tokens". */
const OpdShift = z.object({
    weekday: z.number().int().min(0).max(6),
    start: hhmm,
    end: hhmm,
    label: z.string().trim().max(40).optional(),
    /** Cap for this shift only. null/omitted = the doctor's (or clinic's) cap. */
    maxTokens: tokenCap.nullable().optional(),
    /** Different fee for this shift (e.g. evening). null/omitted = the doctor's fee. */
    feePaise: paise.nullable().optional(),
});

/** The doctor's whole week. Replaces the current schedule (send [] to clear it). */
export const ReplaceScheduleBody = z
    .object({ shifts: z.array(OpdShift).max(28) })
    .superRefine((b, ctx) => {
        for (const [index, message] of Object.entries(shiftProblems(b.shifts))) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["shifts", Number(index)], message });
        }
    });
export type ReplaceScheduleInput = z.infer<typeof ReplaceScheduleBody>;

// ── Leave days / custom hours ────────────────────────────────────────────────

const localDate = z.string().trim().refine(isLocalDate, "Use a real date as YYYY-MM-DD");

export const ExceptionParams = z.object({ doctorId: id, exceptionId: id });
export type ExceptionParamsInput = z.infer<typeof ExceptionParams>;

export const ListExceptionsQuery = z.object({
    from: localDate.optional(),
    to: localDate.optional(),
});
export type ListExceptionsInput = z.infer<typeof ListExceptionsQuery>;

export const AddExceptionBody = z
    .object({
        date: localDate,
        /** CLOSED = no OPD that day (leave / holiday). CUSTOM_HOURS = different hours that day. */
        type: z.enum(["CLOSED", "CUSTOM_HOURS"]),
        start: hhmm.optional(),
        end: hhmm.optional(),
        reason: z.string().trim().max(200).optional(),
    })
    .superRefine((b, ctx) => {
        if (b.type === "CUSTOM_HOURS") {
            if (!b.start || !b.end) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["start"],
                    message: "Give start and end for custom hours",
                });
            } else if (hhmmToMinutes(b.end) - hhmmToMinutes(b.start) < 15) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["end"],
                    message: "End must be at least 15 minutes after start",
                });
            }
        } else if (b.start || b.end) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["start"],
                message: "A closed day has no hours",
            });
        }
    });
export type AddExceptionInput = z.infer<typeof AddExceptionBody>;
