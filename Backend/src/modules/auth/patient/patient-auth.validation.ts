import { z } from "zod";

/** Request bodies for /api/auth/patient/*. */

export const OtpRequestBody = z.object({
    phone: z.string().trim().min(1, "Enter your mobile number").max(25),
});
export type OtpRequestInput = z.infer<typeof OtpRequestBody>;

export const OtpVerifyBody = z.object({
    challengeId: z.string().trim().min(1).max(40),
    code: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "Enter the 6-digit code"),
});
export type OtpVerifyInput = z.infer<typeof OtpVerifyBody>;
