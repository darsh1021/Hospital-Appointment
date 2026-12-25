import { z } from "zod";
import { MAX_PASSWORD_LENGTH } from "../../utils/crypto.js";
import {
    cleanAccountNumber,
    isValidAccountNumber,
    isValidIfsc,
    isValidUpiId,
} from "./payout.rules.js";

/** Request bodies for the organization (the business) and its payout account. */

const BankAccount = z
    .object({
        accountHolderName: z.string().trim().min(2, "Enter the name on the account").max(100),
        accountNumber: z
            .string()
            .transform(cleanAccountNumber)
            .refine(isValidAccountNumber, "Account number must be 9–18 digits"),
        /** Typed twice, like every bank form: catches a wrong digit before money goes astray. */
        confirmAccountNumber: z.string().transform(cleanAccountNumber),
        ifsc: z
            .string()
            .trim()
            .toUpperCase()
            .refine(isValidIfsc, "IFSC looks like HDFC0001234 (11 characters, 5th is zero)"),
        bankName: z.string().trim().max(80).optional(),
    })
    .refine((b) => b.accountNumber === b.confirmAccountNumber, {
        message: "The two account numbers don't match",
        path: ["confirmAccountNumber"],
    });

/**
 * Where patients' online payments go. Give a UPI ID, a bank account, or both.
 * Used at sign-up and when the owner changes it later.
 */
export const PayoutDetails = z
    .object({
        upiId: z
            .string()
            .trim()
            .toLowerCase()
            .refine(isValidUpiId, "UPI ID looks like name@bank, e.g. drmehta@okicici")
            .optional(),
        bankAccount: BankAccount.optional(),
    })
    .refine((p) => p.upiId || p.bankAccount, {
        message: "Give a UPI ID or bank account details",
        path: ["upiId"],
    });
export type PayoutDetailsInput = z.infer<typeof PayoutDetails>;

/**
 * Replace the payout account. The owner must type their password again: if someone steals a
 * logged-in session, they still can't redirect the clinic's money.
 */
export const ReplacePayoutBody = z.object({
    password: z.string().min(1, "Enter your password to confirm").max(MAX_PASSWORD_LENGTH),
    payout: PayoutDetails,
});
export type ReplacePayoutInput = z.infer<typeof ReplacePayoutBody>;

export const UpdateOrganizationBody = z
    .object({
        name: z.string().trim().min(2).max(120).optional(),
        billingEmail: z.string().trim().toLowerCase().email().max(254).nullable().optional(),
        billingPhone: z.string().trim().max(25).nullable().optional(),
        /** 15-character GST number, printed on our invoices to the organization. */
        gstin: z
            .string()
            .trim()
            .toUpperCase()
            .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, "GSTIN looks like 27ABCDE1234F1Z5")
            .nullable()
            .optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["name"],
    });
export type UpdateOrganizationInput = z.infer<typeof UpdateOrganizationBody>;
