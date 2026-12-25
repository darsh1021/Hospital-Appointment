import { z } from "zod";
import { isLocalDate } from "../../utils/time.js";

/** Report filters. Dates are the clinic's local dates (YYYY-MM-DD). */

const date = z.string().trim().refine(isLocalDate, "Use a real date as YYYY-MM-DD");

/** Default: the last 30 days. Clipped to the owner's history window. */
export const RangeQuery = z.object({ from: date.optional(), to: date.optional() });
export type RangeInput = z.infer<typeof RangeQuery>;

export const DayQuery = z.object({ date: date.optional() });
export type DayInput = z.infer<typeof DayQuery>;
