import { z } from "zod";
import {
    AnswersSchema,
    LocalDateSchema,
    NewProfileSchema,
    ProfileBasics,
    SessionStart,
    id,
} from "../patients/patients.validation.js";

/** Public clinic page and patient self-booking. */

export const SlugParams = z.object({
    slug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9-]{3,60}$/, "Unknown clinic"),
});
export type SlugParamsInput = z.infer<typeof SlugParams>;

export const AvailabilityQuery = z.object({ date: LocalDateSchema.optional() });
export type AvailabilityInput = z.infer<typeof AvailabilityQuery>;

export const OnlineBookingBody = z.object({
    doctorId: id,
    date: LocalDateSchema,
    /** The session's start time, as listed by /availability: "10:00". */
    start: SessionStart,
    /** One of your family members at this clinic, or a new one. */
    patient: z.union([z.object({ patientId: id }).merge(ProfileBasics), NewProfileSchema]),
    answers: AnswersSchema,
});
export type OnlineBookingInput = z.infer<typeof OnlineBookingBody>;

export const TokenParams = z.object({ tokenId: id });
export type TokenParamsInput = z.infer<typeof TokenParams>;

export const MyTokensQuery = z.object({
    scope: z.enum(["upcoming", "past", "all"]).default("upcoming"),
});
export type MyTokensInput = z.infer<typeof MyTokensQuery>;

export const CancelBody = z.object({ reason: z.string().trim().max(200).optional() });
export type CancelInput = z.infer<typeof CancelBody>;
