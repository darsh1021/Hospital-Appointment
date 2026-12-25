import type { RequestHandler } from "express";
import type { ZodType, ZodTypeDef } from "zod";
import { errors, zodToDetails } from "../utils/errors.js";

type Schema<T> = ZodType<T, ZodTypeDef, unknown>;

/** The schemas of a validate() middleware, readable by the OpenAPI generator (src/docs/openapi.ts). */
export const VALIDATION_SCHEMAS = Symbol.for("clinic-queue.validationSchemas");
export type ValidationSchemas = { body?: ZodType; query?: ZodType; params?: ZodType };

/**
 * Validate body / query / params with zod before the handler runs. All three are checked and
 * every problem is reported at once ("body.phone", "query.date"…) as a 422 VALIDATION_FAILED.
 * The parsed (typed, trimmed, defaulted) values go to req.valid; req.body is replaced too.
 * Unknown body keys are dropped by zod's default object parsing, so clients can't sneak in
 * fields like { "isActive": false } that the schema doesn't list.
 *
 *   router.post("/…", validate({ body: CreateTokenBody }), asyncHandler(async (req, res) => {
 *       const body = req.valid!.body as z.infer<typeof CreateTokenBody>;
 *   }));
 */
export const validate = <B = unknown, Q = unknown, P = unknown>(schemas: {
    body?: Schema<B>;
    query?: Schema<Q>;
    params?: Schema<P>;
}): RequestHandler => {
    const middleware: RequestHandler = (req, _res, next) => {
        const details: Record<string, string> = {};
        const valid: NonNullable<Express.Request["valid"]> = {};

        for (const part of ["params", "query", "body"] as const) {
            const schema = schemas[part];
            if (!schema) continue;
            const result = schema.safeParse(req[part] ?? {});
            if (result.success) valid[part] = result.data;
            else
                for (const [k, v] of Object.entries(zodToDetails(result.error)))
                    details[`${part}.${k}`] = v;
        }

        if (Object.keys(details).length) return next(errors.validation(details));
        if (valid.body !== undefined) req.body = valid.body;
        req.valid = valid;
        next();
    };
    (middleware as RequestHandler & { [VALIDATION_SCHEMAS]?: ValidationSchemas })[
        VALIDATION_SCHEMAS
    ] = schemas;
    return middleware;
};
