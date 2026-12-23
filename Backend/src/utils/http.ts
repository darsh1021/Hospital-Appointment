import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodType, ZodTypeDef } from "zod";
import { errors, zodToDetails } from "./errors.js";

/**
 * One response shape for the whole API:
 *   success: { success: true,  data, meta? }
 *   failure: { success: false, error: { code, message, details? } }   (see middleware/errorHandler)
 */
export const ok = <T>(res: Response, data: T, meta?: Record<string, unknown>, status = 200) =>
    res.status(status).json(meta ? { success: true, data, meta } : { success: true, data });

export const created = <T>(res: Response, data: T) => ok(res, data, undefined, 201);

export const noContent = (res: Response) => res.status(204).end();

/**
 * Express 4 does not catch rejected promises. Wrap every async handler so thrown
 * AppErrors reach the error middleware: `router.get("/", asyncHandler(async (req, res) => …))`.
 */
export const asyncHandler =
    <Req extends Request = Request>(
        fn: (req: Req, res: Response, next: NextFunction) => Promise<unknown>,
    ): RequestHandler =>
    (req, res, next) => {
        fn(req as Req, res, next).catch(next);
    };

/** Validate untrusted input with a zod schema; throws a 422 VALIDATION_FAILED with per-field messages. */
export const parse = <T>(schema: ZodType<T, ZodTypeDef, unknown>, input: unknown): T => {
    const result = schema.safeParse(input);
    if (!result.success) throw errors.validation(zodToDetails(result.error));
    return result.data;
};

// ── Pagination ───────────────────────────────────────────────────────────────
export type Page = { page: number; limit: number; skip: number; take: number };

/** Read ?page=&limit= safely: page ≥ 1, 1 ≤ limit ≤ maxLimit. */
export const parsePage = (
    query: Record<string, unknown>,
    defaults = { limit: 20, maxLimit: 100 },
): Page => {
    const toInt = (v: unknown, fallback: number) => {
        const n = Number.parseInt(String(v ?? ""), 10);
        return Number.isFinite(n) ? n : fallback;
    };
    const page = Math.max(1, toInt(query.page, 1));
    const limit = Math.min(defaults.maxLimit, Math.max(1, toInt(query.limit, defaults.limit)));
    return { page, limit, skip: (page - 1) * limit, take: limit };
};

export const pageMeta = (p: Page, total: number) => ({
    page: p.page,
    limit: p.limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / p.limit)),
});
