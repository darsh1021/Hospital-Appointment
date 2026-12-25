import { z } from "zod";
import { isValidTimezone } from "../../utils/time.js";

/** Request bodies for clinic details and settings. */

const hhmm = z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM, e.g. 00:00 or 06:30");

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Contact + address fields, shared by "create" and "update". */
const ClinicDetails = {
    category: optionalText(60),
    phone: optionalText(25),
    email: z
        .string()
        .trim()
        .toLowerCase()
        .email("Enter a valid email")
        .max(254)
        .nullable()
        .optional(),
    addressLine: optionalText(200),
    city: optionalText(80),
    state: optionalText(80),
    pinCode: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "PIN code must be 6 digits")
        .nullable()
        .optional(),
    timezone: z
        .string()
        .trim()
        .refine(isValidTimezone, "Unknown time zone (use e.g. Asia/Kolkata)")
        .optional(),
};

/** Booking rules the clinic admin controls. */
const BookingRules = {
    /** When booking for a day opens, local time. "00:00" = midnight. */
    bookingOpensAt: hhmm.optional(),
    /** 0 = same day only; 1 = can also book tomorrow, … (up to what the plan allows). */
    advanceBookingDays: z.number().int().min(0).max(365).optional(),
    /** How many past days of tokens the dashboards show (organization owner only). */
    dashboardHistoryDays: z.number().int().min(1).max(3650).optional(),
    /** Can anyone with the tracking link see the live queue (numbers only)? false = login only. (owner only) */
    publicTrackingEnabled: z.boolean().optional(),
    /** Live tokens one mobile number may hold here per day, all family members together. null = no limit. (owner only) */
    maxTokensPerPhonePerDay: z.number().int().min(1).max(50).nullable().optional(),
    /** Close a forgotten session this many minutes after its planned end. null = never. (owner only) */
    autoCloseAfterMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    /** Patients can't cancel online from this many minutes before their session starts. null = no cutoff. (owner only) */
    cancellationCutoffMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    /** Booking asks for the patient's gender / age. */
    requirePatientGender: z.boolean().optional(),
    requirePatientAge: z.boolean().optional(),
    /** Default token cap per doctor session (doctor / shift settings can override). null = no cap. */
    defaultMaxTokensPerSession: z.number().int().min(1).max(2000).nullable().optional(),
};

export const CreateClinicBody = z.object({
    name: z.string().trim().min(2, "Enter the clinic name").max(120),
    ...ClinicDetails,
    ...BookingRules,
});
export type CreateClinicInput = z.infer<typeof CreateClinicBody>;

export const UpdateClinicBody = z
    .object({
        name: z.string().trim().min(2).max(120).optional(),
        /** The public page address: /c/<slug>. Lowercase letters, digits and dashes. */
        slug: z.string().trim().toLowerCase().min(3).max(60).optional(),
        ...ClinicDetails,
        ...BookingRules,
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["name"],
    });
export type UpdateClinicInput = z.infer<typeof UpdateClinicBody>;
