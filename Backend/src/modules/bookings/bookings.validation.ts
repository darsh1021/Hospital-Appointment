import { z } from "zod";
import { isSingleAmount } from "../../utils/money.js";
import {
    AnswersSchema,
    LocalDateSchema,
    NewProfileSchema,
    ProfileBasics,
    SessionStart,
    id,
} from "../patients/patients.validation.js";

/** Reception desk: walk-ins, phone bookings, the day's list, cancellations, payments. */

const paise = z
    .number()
    .int()
    .refine(isSingleAmount, "Must be between ₹0 and ₹10,00,000 (in paise)");
const DeskPaymentMethod = z.enum(["CASH", "UPI", "CARD"]);

export const DeskBookingBody = z.object({
    doctorId: id,
    /** Default: today (clinic time). */
    date: LocalDateSchema.optional(),
    /** Session start as listed on the day board: "10:00". */
    start: SessionStart,
    /** WALK_IN = the patient is here now (marked arrived). RECEPTION = booked by phone. */
    source: z.enum(["WALK_IN", "RECEPTION"]).default("WALK_IN"),
    /** URGENT goes to the front of the waiting line. */
    priority: z.enum(["NORMAL", "URGENT"]).default("NORMAL"),
    /** An existing patient, or a new one (phone optional: some patients have none). */
    /**
     * An existing patient (add `phone` if they have none on file yet), or a new one. The mobile
     * number is required for every booking, walk-ins included.
     */
    patient: z.union([
        z
            .object({ patientId: id, phone: z.string().trim().max(25).optional() })
            .merge(ProfileBasics),
        NewProfileSchema.extend({
            phone: z.string().trim().min(1, "Enter the patient's mobile number").max(25),
            fileNumber: z.string().trim().max(40).optional(),
        }),
    ]),
    answers: AnswersSchema,
    /** Money taken at the desk now. Omit to collect later (or online). */
    payment: z.object({ method: DeskPaymentMethod, amountPaise: paise.optional() }).optional(),
    notes: z.string().trim().max(300).optional(),
});
export type DeskBookingInput = z.infer<typeof DeskBookingBody>;

export const ListTokensQuery = z.object({
    /** Default: today. */
    date: LocalDateSchema.optional(),
    doctorId: id.optional(),
    sessionId: id.optional(),
    status: z
        .enum([
            "BOOKED",
            "ARRIVED",
            "IN_CONSULTATION",
            "COMPLETED",
            "SKIPPED",
            "CANCELLED",
            "NO_SHOW",
        ])
        .optional(),
});
export type ListTokensInput = z.infer<typeof ListTokensQuery>;

export const TokenParams = z.object({ tokenId: id });
export type TokenParamsInput = z.infer<typeof TokenParams>;

export const DeskCancelBody = z.object({
    reason: z.string().trim().min(2, "Give a reason").max(200),
});
export type DeskCancelInput = z.infer<typeof DeskCancelBody>;

export const RecordPaymentBody = z.object({
    method: DeskPaymentMethod,
    /** Default: whatever is still due. */
    amountPaise: paise.optional(),
    remarks: z.string().trim().max(200).optional(),
});
export type RecordPaymentInput = z.infer<typeof RecordPaymentBody>;

/** The patient reached the clinic. Take the fee at the same time if they pay at the desk. */
export const CheckInBody = z.object({
    payment: z.object({ method: DeskPaymentMethod, amountPaise: paise.optional() }).optional(),
});
export type CheckInInput = z.infer<typeof CheckInBody>;

export const DayBoardQuery = z.object({
    date: LocalDateSchema.optional(),
    doctorId: id.optional(),
});
export type DayBoardInput = z.infer<typeof DayBoardQuery>;
