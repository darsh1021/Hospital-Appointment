import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client.js";
import { AppError, errors, toAppError } from "../../../src/utils/errors.js";
import { pageMeta, parse, parsePage } from "../../../src/utils/http.js";

describe("errors", () => {
    it("builds typed errors with stable codes", () => {
        const e = errors.sessionFull(400);
        expect(e).toBeInstanceOf(AppError);
        expect(e).toMatchObject({ status: 409, code: "SESSION_FULL", details: { maxTokens: 400 } });
        expect(errors.rateLimited(20)).toMatchObject({ status: 429, retryAfterSec: 20 });
    });

    it("maps Prisma unique violations to 409 without leaking SQL", () => {
        const p = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "6",
            meta: { target: ["slug"] },
        });
        expect(toAppError(p)).toMatchObject({
            status: 409,
            code: "CONFLICT",
            details: { fields: "slug" },
        });
    });

    it("unknown errors become a generic 500", () => {
        const e = toAppError(new Error("connection refused at 10.0.0.5"));
        expect(e).toMatchObject({ status: 500, code: "INTERNAL" });
        expect(e.message).not.toContain("10.0.0.5");
    });
});

describe("http helpers", () => {
    it("parse() returns typed data or a 422 with per-field messages", () => {
        const schema = z.object({ name: z.string().min(2), age: z.number().int() });
        expect(parse(schema, { name: "Rahul", age: 32 })).toEqual({ name: "Rahul", age: 32 });
        try {
            parse(schema, { name: "R", age: "x" });
            expect.unreachable();
        } catch (e) {
            expect(e).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
            expect(Object.keys((e as AppError).details as object)).toEqual(["name", "age"]);
        }
    });

    it("pagination is clamped to safe values", () => {
        expect(parsePage({ page: "3", limit: "10" })).toEqual({
            page: 3,
            limit: 10,
            skip: 20,
            take: 10,
        });
        expect(parsePage({ page: "-1", limit: "5000" })).toEqual({
            page: 1,
            limit: 100,
            skip: 0,
            take: 100,
        });
        expect(parsePage({})).toEqual({ page: 1, limit: 20, skip: 0, take: 20 });
        expect(pageMeta({ page: 1, limit: 20, skip: 0, take: 20 }, 41)).toEqual({
            page: 1,
            limit: 20,
            total: 41,
            totalPages: 3,
        });
    });
});
