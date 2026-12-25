import type { RequestHandler, Router } from "express";
import type { ZodType } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
    optionalPatient,
    requirePatient,
    requirePlatform,
    requireStaff,
    requireStaffAllowPasswordChange,
} from "../middleware/index.js";
import { VALIDATION_SCHEMAS, type ValidationSchemas } from "../middleware/validate.js";
import { API_MOUNTS, type ApiMount } from "../routes/index.js";

/**
 * OpenAPI 3 description of the API, generated from the routes themselves: every endpoint, its
 * login, and the exact rules for body / query / path parameters (from the zod schemas used by
 * validate()). Nothing to keep in sync by hand: add a route, it appears here.
 *
 * Responses are described by their common envelope ({ success, data } / { success, error }); the
 * shape of each `data` is not formally typed yet (see docs/TODO.md).
 */

type Layer = {
    route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] };
    handle: RequestHandler;
};

type Login =
    | "staff"
    | "staff (also on a temporary password)"
    | "patient"
    | "patient (optional)"
    | "platform"
    | null;

const loginOf = (h: RequestHandler): Login | undefined =>
    h === requireStaff
        ? "staff"
        : h === requireStaffAllowPasswordChange
          ? "staff (also on a temporary password)"
          : h === requirePatient
            ? "patient"
            : h === optionalPatient
              ? "patient (optional)"
              : h === requirePlatform
                ? "platform"
                : undefined;

const schemasOf = (h: RequestHandler) =>
    (h as RequestHandler & { [VALIDATION_SCHEMAS]?: ValidationSchemas })[VALIDATION_SCHEMAS];

const json = (schema: ZodType) => {
    const s = zodToJsonSchema(schema, { target: "openApi3", $refStrategy: "none" }) as Record<
        string,
        unknown
    >;
    delete s.$schema;
    return s;
};

/** "/clinics/:clinicId/tokens" + "/:tokenId/cancel" → "/clinics/{clinicId}/tokens/{tokenId}/cancel" */
const toOpenApiPath = (mount: string, route: string) =>
    (`/api${mount}${route === "/" ? "" : route}` || "/").replace(/:([A-Za-z0-9_]+)/g, "{$1}");

/** Section in the API browser, from where the module is mounted. */
const TAGS: [RegExp, string][] = [
    [/^\/auth\/staff/, "Auth: staff"],
    [/^\/auth\/patient/, "Auth: patient"],
    [/^\/platform\/auth/, "Auth: platform"],
    [/^\/platform/, "Platform admin"],
    [/^\/public\/clinics/, "Public clinic page & booking"],
    [/^\/public\/track/, "Tracking link"],
    [/^\/patient/, "Patient: my tokens"],
    [/^\/organizations\/[^/]+\/reports/, "Reports"],
    [/^\/organizations/, "Organization"],
    [/^\/clinics\/[^/]+\/staff/, "Clinic staff"],
    [/^\/clinics\/[^/]+\/doctors/, "Doctors"],
    [/^\/clinics\/[^/]+\/form-fields/, "Form fields"],
    [/^\/clinics\/[^/]+\/(sessions|tokens)/, "Reception desk"],
    [/^\/clinics\/[^/]+\/patients/, "Patients"],
    [/^\/clinics\/[^/]+\/reports/, "Reports"],
    [/^\/clinics\/[^/]+\/queue/, "Live queue"],
    [/^\/clinics/, "Clinic"],
];
const tagOf = (mount: string) => TAGS.find(([re]) => re.test(mount))?.[1] ?? "Other";

const operationId = (method: string, path: string) =>
    method +
    path
        .replace(/^\/api/, "")
        .split(/[/{}.-]+/)
        .filter(Boolean)
        .map((w) => w[0].toUpperCase() + w.slice(1))
        .join("");

const errorResponse = (description: string) => ({
    description,
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

export const buildOpenApi = (apiRouter: Router, info: { version: string; serverUrl?: string }) => {
    const mounts = (apiRouter as Router & { [API_MOUNTS]?: ApiMount[] })[API_MOUNTS];
    if (!mounts) throw new Error("This router wasn't made by createApiRouter()");

    const paths: Record<string, Record<string, unknown>> = {};
    for (const { path: mountPath, router } of mounts) {
        let routerLogin: Login = null;
        for (const layer of (router as unknown as { stack: Layer[] }).stack) {
            if (!layer.route) {
                routerLogin = loginOf(layer.handle) ?? routerLogin; // router.use(requireStaff, …)
                continue;
            }
            const handles = layer.route.stack.map((l) => l.handle);
            const login = handles.map(loginOf).find(Boolean) ?? routerLogin;
            const schemas = handles.map(schemasOf).find(Boolean) ?? {};
            const fullPath = toOpenApiPath(mountPath, layer.route.path);

            const parameters: Record<string, unknown>[] = [];
            const pathParams = [...fullPath.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
            const paramSchema = schemas.params ? json(schemas.params) : null;
            for (const name of pathParams) {
                const props = (paramSchema?.properties ?? {}) as Record<string, unknown>;
                parameters.push({
                    name,
                    in: "path",
                    required: true,
                    schema: props[name] ?? { type: "string" },
                });
            }
            if (schemas.query) {
                const q = json(schemas.query);
                const required = new Set((q.required as string[] | undefined) ?? []);
                for (const [name, schema] of Object.entries(
                    (q.properties ?? {}) as Record<string, unknown>,
                )) {
                    parameters.push({ name, in: "query", required: required.has(name), schema });
                }
            }

            for (const method of Object.keys(layer.route.methods)) {
                const responses: Record<string, unknown> = {
                    "2XX": {
                        description:
                            "Success: `{ success: true, data }` (201 when something was created)",
                        content: {
                            "application/json": {
                                schema: { $ref: "#/components/schemas/Success" },
                            },
                        },
                    },
                };
                if (schemas.body || schemas.query || schemas.params)
                    responses["422"] = errorResponse(
                        "Invalid input (`error.details` names each field)",
                    );
                if (login && !login.includes("optional"))
                    responses["401"] = errorResponse("Not logged in / session ended");
                if (login?.startsWith("staff") || login === "platform")
                    responses["403"] = errorResponse("Not allowed for your role or plan");
                if (pathParams.length) responses["404"] = errorResponse("Not found (or not yours)");
                responses["429"] = errorResponse("Too many requests (see `Retry-After`)");

                paths[fullPath] ??= {};
                paths[fullPath][method] = {
                    tags: [tagOf(mountPath)],
                    operationId: operationId(method, fullPath),
                    summary: `${method.toUpperCase()} ${fullPath.replace(/^\/api/, "")}`,
                    description: login ? `Login: **${login}**` : "No login needed.",
                    ...(login && !login.includes("optional") ? { security: [{ bearer: [] }] } : {}),
                    ...(parameters.length ? { parameters } : {}),
                    ...(schemas.body
                        ? {
                              requestBody: {
                                  required: true,
                                  content: { "application/json": { schema: json(schemas.body) } },
                              },
                          }
                        : {}),
                    responses,
                };
            }
        }
    }

    return {
        openapi: "3.0.3",
        info: {
            title: "Clinic Queue API",
            version: info.version,
            description: [
                "Token booking and live queue for clinics. Generated from the routes (`npm run docs:openapi`).",
                "",
                "- **Login:** send `Authorization: Bearer <accessToken>` (staff, patient or platform token). Access tokens last 15 minutes; refresh with the httpOnly refresh cookie (`POST …/refresh`).",
                "- **Responses:** `{ success: true, data }` or `{ success: false, error: { code, message, details?, requestId } }`.",
                "- **Money:** integer paise (50000 = ₹500). **Dates:** the clinic's local date `YYYY-MM-DD`; **times:** `HH:MM`.",
                "- **Live updates:** socket.io, see docs/REALTIME.md.",
            ].join("\n"),
        },
        servers: [{ url: info.serverUrl ?? "http://localhost:5000" }],
        components: {
            securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
            schemas: {
                Success: {
                    type: "object",
                    required: ["success", "data"],
                    properties: {
                        success: { type: "boolean", enum: [true] },
                        data: { type: "object" },
                    },
                },
                Error: {
                    type: "object",
                    required: ["success", "error"],
                    properties: {
                        success: { type: "boolean", enum: [false] },
                        error: {
                            type: "object",
                            required: ["code", "message"],
                            properties: {
                                code: { type: "string", example: "VALIDATION_FAILED" },
                                message: { type: "string" },
                                details: { type: "object", additionalProperties: true },
                                requestId: { type: "string" },
                            },
                        },
                    },
                },
            },
        },
        tags: [...new Set(TAGS.map(([, t]) => t))].map((name) => ({ name })),
        paths,
    };
};

/** A Swagger UI page for the spec (development only: loads the viewer from a CDN). */
export const swaggerUiHtml = (specUrl: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Clinic Queue API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui.css">
</head>
<body>
<div id="swagger"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui-bundle.js" crossorigin></script>
<script>
  window.ui = SwaggerUIBundle({ url: ${JSON.stringify(specUrl)}, dom_id: "#swagger", persistAuthorization: true });
</script>
</body>
</html>`;

/** The page needs the viewer's scripts and styles from the CDN (the API's normal CSP blocks them). */
export const SWAGGER_UI_CSP = [
    "default-src 'self'",
    "script-src 'self' https://unpkg.com 'unsafe-inline'",
    "style-src 'self' https://unpkg.com 'unsafe-inline'",
    "img-src 'self' data: https://unpkg.com",
    "connect-src 'self'",
].join("; ");
