import { z } from "zod";
import { MAX_PASSWORD_LENGTH } from "../../../utils/crypto.js";
import { PayoutDetails } from "../../organizations/organizations.validation.js";
import { DoctorDetails } from "../../staff/staff.validation.js";

/** Request bodies for /api/auth/staff/*. The types below are what controllers and services use. */

export const LoginBody = z.object({
    identifier: z.string().trim().min(1, "Enter your email or mobile number").max(254),
    password: z.string().min(1, "Enter your password").max(MAX_PASSWORD_LENGTH),
});
export type LoginInput = z.infer<typeof LoginBody>;

export const ChangePasswordBody = z.object({
    currentPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH),
    newPassword: z.string().max(MAX_PASSWORD_LENGTH),
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordBody>;

export const SignupBody = z.object({
    name: z.string().trim().min(2, "Enter your name").max(100),
    email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
    phone: z.string().trim().max(25).optional(),
    password: z.string().max(MAX_PASSWORD_LENGTH),
    organizationName: z.string().trim().min(2, "Enter your practice or business name").max(120),
    clinic: z.object({
        name: z.string().trim().min(2, "Enter the clinic name").max(120),
        category: z.string().trim().max(60).optional(),
        city: z.string().trim().max(80).optional(),
        state: z.string().trim().max(80).optional(),
    }),
    /** Plan code ("clinic-1", "clinic-2"…). Default: the first public plan. */
    planCode: z.string().trim().max(40).optional(),
    /**
     * Where patients' online payments should go: UPI ID and/or bank account. Optional here (the
     * owner can add it later); needed before the clinic accepts online payments.
     */
    payout: PayoutDetails.optional(),
    /**
     * "I am also the doctor": the owner consults at this clinic. Creates their doctor profile
     * (specialty, fee…) straight away, so a one-doctor clinic only has to set its timings.
     */
    doctor: DoctorDetails.optional(),
});
export type SignupInput = z.infer<typeof SignupBody>;

/** "Forgot password": the email or mobile number they log in with. */
export const ForgotPasswordBody = z.object({
    identifier: z.string().trim().min(1, "Enter your email or mobile number").max(254),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordBody>;

/** The code from the SMS and the new password. */
export const ResetWithCodeBody = z.object({
    challengeId: z.string().trim().min(1).max(40),
    code: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "Enter the 6-digit code"),
    newPassword: z.string().max(MAX_PASSWORD_LENGTH),
});
export type ResetWithCodeInput = z.infer<typeof ResetWithCodeBody>;
