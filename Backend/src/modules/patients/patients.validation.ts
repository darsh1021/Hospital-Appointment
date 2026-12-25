import { z } from "zod";
import { isLocalDate } from "../../utils/time.js";

/** Shared patient-profile shapes (used by online booking and the reception desk). */

export const id = z.string().trim().min(10).max(40);

export const LocalDateSchema = z
    .string()
    .trim()
    .refine(isLocalDate, "Use a real date as YYYY-MM-DD");

/** "HH:MM" 24-hour: the start of the session being booked, e.g. "10:00". */
export const SessionStart = z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Give the session start as HH:MM, e.g. 10:00");

export const NewProfileSchema = z.object({
    /** Extra spaces are squashed ("rahul  sharma " → "rahul sharma") so the same name always matches. */
    name: z
        .string()
        .trim()
        .min(2, "Enter the patient's name")
        .max(100)
        .transform((n) => n.replace(/\s+/g, " ")),
    gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
    /** Date of birth, YYYY-MM-DD. */
    dob: LocalDateSchema.refine(
        (d) => d <= new Date().toISOString().slice(0, 10),
        "Date of birth can't be in the future",
    ).optional(),
    /** Age in years ("45"): easier than a date of birth at the desk. Stored as a year of birth. */
    age: z.number().int().min(0, "Age can't be negative").max(120, "Enter a real age").optional(),
});

/** Details that can be added to an existing profile when booking (e.g. the clinic now asks for age). */
export const ProfileBasics = NewProfileSchema.pick({ gender: true, dob: true, age: true });

/** Answers to the clinic's custom form fields: { "blood_group": "B+", … }. Checked against the form. */
export const AnswersSchema = z.record(z.string().max(40), z.unknown()).optional();

export const PatientParams = z.object({ patientId: id });

export const SearchPatientsQuery = z.object({
    search: z.string().trim().min(2, "Type at least 2 characters").max(60),
});
