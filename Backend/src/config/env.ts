import "dotenv/config";
import { z } from "zod";

/**
 * All configuration, validated once at startup.
 * A missing or weak value stops the server with a clear message instead of failing later.
 * Import `env` everywhere; never read process.env directly elsewhere.
 */
const schema = z
    .object({
        NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
        PORT: z.coerce.number().int().positive().default(5000),
        DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

        /** Signs customer tokens (clinic staff + patients). */
        JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
        /** Signs platform-staff tokens. Must differ from JWT_SECRET so the two logins can never be swapped. */
        PLATFORM_JWT_SECRET: z
            .string()
            .min(32, "PLATFORM_JWT_SECRET must be at least 32 characters"),
        /** Secret mixed into OTP hashes so a leaked DB row can't be brute-forced offline. */
        OTP_PEPPER: z.string().min(16, "OTP_PEPPER must be at least 16 characters"),

        /** Short-lived access tokens; refresh tokens renew them. */
        ACCESS_TOKEN_TTL_MIN: z.coerce.number().int().positive().default(15),
        REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
        PLATFORM_SESSION_TTL_HOURS: z.coerce.number().int().positive().default(8),

        /** Comma-separated list of allowed browser origins. */
        CORS_ORIGINS: z
            .string()
            .default("http://localhost:5173")
            .transform((s) =>
                s
                    .split(",")
                    .map((o) => o.trim())
                    .filter(Boolean),
            ),

        /** Where patients open the app (the frontend). Clinic QR codes and links point here: <url>/c/<clinic>. */
        PUBLIC_APP_URL: z
            .string()
            .url("PUBLIC_APP_URL must be a full URL, e.g. https://book.example.com")
            .default("http://localhost:5173")
            .transform((u) => u.replace(/\/+$/, "")),

        /** Proxies in front of the app (load balancer, Nginx, Cloudflare) so req.ip is the real client. 0 = none. */
        TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),

        /** Encrypts clinic owners' bank account numbers at rest. 32 random bytes, base64. */
        PAYOUT_ENCRYPTION_KEY: z
            .string()
            .refine(
                (k) => Buffer.from(k, "base64").length === 32,
                "PAYOUT_ENCRYPTION_KEY must be 32 bytes, base64-encoded",
            ),
        /** Who delivers OTP SMS. "console" prints them in the server log (development only). */
        SMS_PROVIDER: z.enum(["console"]).default("console"),

        /**
         * How patients log in:
         *   OTP         mobile number + SMS code (the real thing; needs an SMS provider)
         *   PHONE_ONLY  mobile number only, NOT verified (temporary, until an SMS provider is set
         *               up: anyone typing a number acts as its owner). See docs/TODO.md.
         */
        /** Run the background jobs (auto-close, nightly statistics…) in this process. With several
         *  servers it's safe to leave on everywhere (a database lock lets one run each job). */
        JOBS_ENABLED: z
            .enum(["true", "false"])
            .default("true")
            .transform((v) => v === "true"),

        PATIENT_LOGIN_MODE: z.enum(["OTP", "PHONE_ONLY"]).default("OTP"),
        /** PHONE_ONLY is refused in production unless this is "true" (a deliberate, documented choice). */
        ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION: z
            .enum(["true", "false"])
            .default("false")
            .transform((v) => v === "true"),
    })
    .refine(
        (e) =>
            e.NODE_ENV !== "production" ||
            e.PATIENT_LOGIN_MODE !== "PHONE_ONLY" ||
            e.ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION,
        {
            message:
                "PATIENT_LOGIN_MODE=PHONE_ONLY lets anyone use any mobile number. Set up OTP, or set ALLOW_UNVERIFIED_PATIENTS_IN_PRODUCTION=true on purpose",
            path: ["PATIENT_LOGIN_MODE"],
        },
    )
    .refine(
        (e) =>
            e.NODE_ENV !== "production" ||
            e.PATIENT_LOGIN_MODE !== "OTP" ||
            e.SMS_PROVIDER !== "console",
        {
            message:
                "SMS_PROVIDER=console prints OTPs to the log; configure a real SMS provider for production",
            path: ["SMS_PROVIDER"],
        },
    )
    .refine((e) => e.JWT_SECRET !== e.PLATFORM_JWT_SECRET, {
        message: "PLATFORM_JWT_SECRET must be different from JWT_SECRET",
        path: ["PLATFORM_JWT_SECRET"],
    });

export type Env = z.infer<typeof schema>;

const parseEnv = (): Env => {
    const result = schema.safeParse(process.env);
    if (!result.success) {
        const lines = result.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
        throw new Error(
            `Invalid environment configuration:\n${lines.join("\n")}\nSee Backend/.env.example.`,
        );
    }
    return result.data;
};

export const env = parseEnv();
export const isProd = env.NODE_ENV === "production";
