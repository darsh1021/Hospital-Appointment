import { z } from "zod";
import { MAX_PASSWORD_LENGTH } from "../../utils/crypto.js";
import { isSingleAmount } from "../../utils/money.js";
import { shiftProblems } from "../../utils/shifts.js";

/** Request bodies and params for /api/clinics/:clinicId/staff/*. */

export const StaffRoleSchema = z.enum(["ADMIN", "DOCTOR", "RECEPTIONIST"]);

export const DoctorDetails = z.object({
    displayName: z.string().trim().min(2).max(100).optional(),
    specialty: z.string().trim().min(2, "Enter the specialty").max(80),
    qualification: z.string().trim().max(120).optional(),
    registrationNumber: z.string().trim().max(60).optional(),
    feePaise: z
        .number()
        .int()
        .refine(isSingleAmount, "Fee must be between ₹0 and ₹10,00,000 (in paise)")
        .optional(),
});
export type DoctorDetailsInput = z.infer<typeof DoctorDetails>;

export const AddStaffBody = z
    .object({
        name: z.string().trim().min(2, "Enter the name").max(100),
        email: z.string().trim().toLowerCase().email("Enter a valid email").max(254).optional(),
        phone: z.string().trim().max(25).optional(),
        role: StaffRoleSchema,
        /** Leave out to have one generated (it's returned once in the response). */
        temporaryPassword: z.string().max(MAX_PASSWORD_LENGTH).optional(),
        doctor: DoctorDetails.optional(),
    })
    .refine((b) => b.email || b.phone, {
        message: "Give an email or a mobile number (they log in with it)",
        path: ["email"],
    })
    .refine((b) => b.role !== "DOCTOR" || b.doctor, {
        message: "Doctor details are required for the DOCTOR role",
        path: ["doctor"],
    });
export type AddStaffInput = z.infer<typeof AddStaffBody>;

export const StaffUserParams = z.object({ userId: z.string().trim().min(10).max(40) });
export type StaffUserParamsInput = z.infer<typeof StaffUserParams>;

export const UpdateStaffBody = z
    .object({
        /** The complete set of roles this person should have here (replaces the current set). */
        roles: z.array(StaffRoleSchema).min(1).max(3).optional(),
        /** false = remove all access to this clinic (their login keeps working elsewhere). */
        isActive: z.boolean().optional(),
        /** Needed when adding the DOCTOR role to someone who has no doctor profile here. */
        doctor: DoctorDetails.optional(),
    })
    .refine((b) => b.roles || b.isActive !== undefined, {
        message: "Nothing to change",
        path: ["roles"],
    });
export type UpdateStaffInput = z.infer<typeof UpdateStaffBody>;

export const ResetPasswordBody = z.object({
    temporaryPassword: z.string().max(MAX_PASSWORD_LENGTH).optional(),
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordBody>;

/** One duty shift: "Monday 09:00–14:00, Morning desk". */
const DutyShift = z.object({
    weekday: z.number().int().min(0).max(6),
    start: z.string().trim(),
    end: z.string().trim(),
    label: z.string().trim().max(40).optional(),
});

/** A staff member's whole week of duty hours. Replaces the current roster ([] clears it). */
export const WorkingHoursBody = z
    .object({ shifts: z.array(DutyShift).max(28) })
    .superRefine((b, ctx) => {
        for (const [index, message] of Object.entries(shiftProblems(b.shifts))) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["shifts", Number(index)], message });
        }
    });
export type WorkingHoursInput = z.infer<typeof WorkingHoursBody>;
