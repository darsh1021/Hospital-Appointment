import { z } from "zod";

/** Requests for running the live queue and tracking a token. */

const id = z.string().trim().min(10).max(40);

export const SessionParams = z.object({ sessionId: id });
export type SessionParamsInput = z.infer<typeof SessionParams>;

/**
 * The token the screen shows as "with the doctor" (null = nobody). If the queue has moved since
 * (another tap, the desk), the action is refused with QUEUE_CHANGED instead of skipping someone.
 * Leave it out to act on whatever is current.
 */
const expectedCurrentTokenId = id.nullable().optional();

export const NextBody = z.object({ expectedCurrentTokenId });
export type NextInput = z.infer<typeof NextBody>;

export const SkipBody = z.object({
    expectedCurrentTokenId,
    /** Call the next patient straight away (default true). */
    callNext: z.boolean().default(true),
});
export type SkipInput = z.infer<typeof SkipBody>;

export const RecallBody = z.object({ tokenId: id });
export type RecallInput = z.infer<typeof RecallBody>;

export const PauseBody = z
    .object({
        reason: z.string().trim().max(100).optional(),
        /** Back in this many minutes… */
        minutes: z.number().int().min(1).max(240).optional(),
        /** …or back at this time (clinic time, HH:MM). */
        until: z
            .string()
            .trim()
            .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Use HH:MM, e.g. 14:00")
            .optional(),
    })
    .refine((b) => !(b.minutes && b.until), {
        message: "Give minutes or until, not both",
        path: ["until"],
    });
export type PauseInput = z.infer<typeof PauseBody>;

export const TokenParams = z.object({ tokenId: id });
export type TokenParamsInput = z.infer<typeof TokenParams>;

/** The tracking code printed on the slip: 6 letters/digits (no 0/O/1/I). */
export const TrackParams = z.object({
    code: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z2-9]{6}$/, "Unknown tracking code"),
});
export type TrackParamsInput = z.infer<typeof TrackParams>;
