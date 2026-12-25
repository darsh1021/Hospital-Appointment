import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Router } from "express";
import { z } from "zod";
import { createApp } from "../../../src/app.js";
import { errors } from "../../../src/utils/errors.js";
import { asyncHandler, ok } from "../../../src/utils/http.js";
import { validate } from "../../../src/middleware/validate.js";
import { serve } from "../../helpers/server.js";

const router = Router();
router.get("/boom", () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2");
});
router.get(
    "/async-boom",
    asyncHandler(async () => {
        throw errors.sessionFull(400);
    }),
);
router.post("/echo", (req, res) => ok(res, req.body));
router.post(
    "/patients",
    validate({
        body: z.object({ name: z.string().trim().min(2), age: z.number().int().min(0) }),
        query: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
    }),
    (req, res) => ok(res, req.valid),
);

let api: Awaited<ReturnType<typeof serve>>;
let down: Awaited<ReturnType<typeof serve>>;
let limited: Awaited<ReturnType<typeof serve>>;

beforeAll(async () => {
    api = await serve(createApp({ apiRouter: router, corsOrigins: ["http://localhost:5173"] }));
    down = await serve(
        createApp({ checkDatabase: async () => Promise.reject(new Error("db down")) }),
    );
    limited = await serve(createApp({ apiRouter: router, apiRequestsPerMinute: 3 }));
});
afterAll(async () => {
    await Promise.all([api.close(), down.close(), limited.close()]);
});

describe("request context and security headers", () => {
    it("health check works and every response carries a request id", async () => {
        const r = await api.request("/health");
        expect(r.status).toBe(200);
        expect(r.json).toEqual({ success: true, data: { status: "ok" } });
        expect(r.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("reuses a safe client request id, replaces an unsafe one", async () => {
        expect(
            (
                await api.request("/health", { headers: { "x-request-id": "mobile-abc-12345" } })
            ).headers.get("x-request-id"),
        ).toBe("mobile-abc-12345");
        const evil = await api.request("/health", {
            headers: { "x-request-id": 'x" injected=1 {}' },
        });
        expect(evil.headers.get("x-request-id")).not.toContain("injected");
    });

    it("sends security headers and hides the framework", async () => {
        const r = await api.request("/health");
        expect(r.headers.get("x-content-type-options")).toBe("nosniff");
        expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
        expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
        expect(r.headers.get("x-powered-by")).toBeNull();
    });
});

describe("CORS", () => {
    it("allows the configured frontend origin", async () => {
        const r = await api.request("/health", { headers: { origin: "http://localhost:5173" } });
        expect(r.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    });

    it("gives unknown origins no CORS headers (the browser blocks them)", async () => {
        const r = await api.request("/health", { headers: { origin: "https://evil.example" } });
        expect(r.headers.get("access-control-allow-origin")).toBeNull();
    });
});

describe("errors", () => {
    it("unknown routes get a 404 in the standard shape", async () => {
        const r = await api.request("/api/nope");
        expect(r.status).toBe(404);
        expect(r.json.success).toBe(false);
        expect(r.json.error).toMatchObject({
            code: "NOT_FOUND",
            requestId: r.headers.get("x-request-id"),
        });
    });

    it("unexpected errors become a generic 500 with no internals leaked", async () => {
        const r = await api.request("/api/boom");
        expect(r.status).toBe(500);
        expect(r.json.error.code).toBe("INTERNAL");
        expect(r.text).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|hunter2|stack/);
    });

    it("AppErrors thrown from async handlers keep their status, code and details", async () => {
        const r = await api.request("/api/async-boom");
        expect(r.status).toBe(409);
        expect(r.json.error).toMatchObject({ code: "SESSION_FULL", details: { maxTokens: 400 } });
    });

    it("rejects malformed JSON with 400 and oversized bodies with 413", async () => {
        const bad = await api.request("/api/echo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{oops",
        });
        expect(bad.status).toBe(400);
        expect(bad.json.error.code).toBe("BAD_REQUEST");

        const big = await api.request("/api/echo", {
            method: "POST",
            json: { x: "a".repeat(150_000) },
        });
        expect(big.status).toBe(413);
        expect(big.json.error.code).toBe("PAYLOAD_TOO_LARGE");
    });

    it("readiness reports 503 when the database is down", async () => {
        expect((await api.request("/ready")).status).toBe(200);
        const r = await down.request("/ready");
        expect(r.status).toBe(503);
        expect(r.json.error.code).toBe("SERVICE_UNAVAILABLE");
    });
});

describe("validate()", () => {
    it("reports every invalid field across body and query at once", async () => {
        const r = await api.request("/api/patients?date=22-12-2026", {
            method: "POST",
            json: { name: "R", age: -1 },
        });
        expect(r.status).toBe(422);
        expect(Object.keys(r.json.error.details).sort()).toEqual([
            "body.age",
            "body.name",
            "query.date",
        ]);
    });

    it("passes parsed values through and drops fields the schema doesn't list", async () => {
        const r = await api.request("/api/patients?date=2026-12-22", {
            method: "POST",
            json: { name: "  Rahul ", age: 32, isAdmin: true },
        });
        expect(r.status).toBe(200);
        expect(r.json.data.body).toEqual({ name: "Rahul", age: 32 });
        expect(r.json.data.query).toEqual({ date: "2026-12-22" });
    });
});

describe("rate limiting", () => {
    it("returns 429 with Retry-After once the limit is hit", async () => {
        for (let i = 0; i < 3; i++)
            expect((await limited.request("/api/echo", { method: "POST", json: {} })).status).toBe(
                200,
            );
        const r = await limited.request("/api/echo", { method: "POST", json: {} });
        expect(r.status).toBe(429);
        expect(r.json.error.code).toBe("RATE_LIMITED");
        expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    });

    it("does not rate-limit the health check", async () => {
        for (let i = 0; i < 5; i++) expect((await limited.request("/health")).status).toBe(200);
    });
});
