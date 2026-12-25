import type { Router } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../../src/app.js";
import { buildOpenApi } from "../../../src/docs/openapi.js";
import { API_MOUNTS, type ApiMount, createApiRouter } from "../../../src/routes/index.js";
import { serve } from "../../helpers/server.js";

/** The OpenAPI description is generated from the routes, so it can't drift from them. */

const api = createApiRouter({ sms: { send: async () => {} } });
const spec = buildOpenApi(api, { version: "test" });
const op = (path: string, method: string) => (spec.paths[path] as Record<string, any>)?.[method];

describe("OpenAPI description", () => {
    it("lists every route the API actually has (nothing missing, nothing invented)", () => {
        const mounts = (api as Router & { [API_MOUNTS]: ApiMount[] })[API_MOUNTS];
        let routes = 0;
        for (const { router } of mounts) {
            for (const layer of (router as unknown as { stack: { route?: { methods: object } }[] })
                .stack) {
                if (layer.route) routes += Object.keys(layer.route.methods).length;
            }
        }
        const operations = Object.values(spec.paths).reduce(
            (n, p) => n + Object.keys(p as object).length,
            0,
        );
        expect(operations).toBe(routes);
        expect(operations).toBeGreaterThan(80);
    });

    it("request bodies carry the exact validation rules", () => {
        const book = op("/api/clinics/{clinicId}/tokens", "post");
        const body = book.requestBody.content["application/json"].schema;
        expect(body.required).toEqual(["doctorId", "start", "patient"]);
        expect(body.properties.source.enum).toEqual(["WALK_IN", "RECEPTION"]);
        expect(body.properties.priority.enum).toEqual(["NORMAL", "URGENT"]);
        expect(book.tags).toEqual(["Reception desk"]);
        expect(book.security).toEqual([{ bearer: [] }]);
    });

    it("path and query parameters, with their rules", () => {
        const summary = op("/api/clinics/{clinicId}/reports/summary", "get");
        expect(
            summary.parameters.map((p: { in: string; name: string }) => `${p.in}:${p.name}`),
        ).toEqual(["path:clinicId", "query:from", "query:to"]);
        const skip = op("/api/clinics/{clinicId}/queue/sessions/{sessionId}/skip", "post");
        expect(
            skip.parameters.find((p: { name: string }) => p.name === "sessionId").schema,
        ).toMatchObject({ type: "string", minLength: 10 });
    });

    it("says which login each route needs", () => {
        expect(op("/api/auth/staff/login", "post").description).toBe("No login needed.");
        expect(op("/api/auth/staff/me", "get").description).toBe(
            "Login: **staff (also on a temporary password)**",
        );
        expect(op("/api/patient/tokens", "get").description).toBe("Login: **patient**");
        expect(op("/api/platform/plans", "get").description).toBe("Login: **platform**");
        expect(op("/api/public/clinics/{slug}", "get").security).toBeUndefined();
    });

    it("operation ids are unique (code generators need that)", () => {
        const ids = Object.values(spec.paths).flatMap((p) =>
            Object.values(p as Record<string, { operationId: string }>).map((o) => o.operationId),
        );
        expect(new Set(ids).size).toBe(ids.length);
    });
});

describe("served in development, not in production", () => {
    let dev: Awaited<ReturnType<typeof serve>>;
    let prod: Awaited<ReturnType<typeof serve>>;
    beforeAll(async () => {
        dev = await serve(createApp({ apiRouter: api }));
        prod = await serve(createApp({ apiRouter: createApiRouter(), apiDocs: false }));
    });
    afterAll(async () => {
        await dev.close();
        await prod.close();
    });

    it("/api/openapi.json and the /api/docs browser", async () => {
        const json = await dev.request("/api/openapi.json");
        expect(json.status).toBe(200);
        expect(json.json.openapi).toBe("3.0.3");
        const docs = await dev.request("/api/docs");
        expect(docs.headers.get("content-type")).toMatch(/text\/html/);
        expect(docs.headers.get("content-security-policy")).toContain("https://unpkg.com");
        expect(docs.text).toContain("SwaggerUIBundle");
    });

    it("switched off: 404", async () => {
        expect((await prod.request("/api/openapi.json")).status).toBe(404);
        expect((await prod.request("/api/docs")).status).toBe(404);
    });
});
