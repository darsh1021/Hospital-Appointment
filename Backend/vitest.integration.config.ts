import { defineConfig } from "vitest/config";

/**
 * Integration tests: real HTTP against a real Postgres database (hospital_appointment_test,
 * created and migrated automatically next to the dev database). Run with: npm run test:integration
 * Files run one at a time because they share the database.
 */
export default defineConfig({
    test: {
        include: ["tests/integration/**/*.test.ts"],
        environment: "node",
        globalSetup: ["tests/integration/globalSetup.ts"],
        setupFiles: ["tests/integration/setupEnv.ts"],
        fileParallelism: false,
        testTimeout: 20_000,
        hookTimeout: 120_000,
        env: {
            NODE_ENV: "test",
            JWT_SECRET: "test-jwt-secret-0123456789-abcdefghijklmnop",
            PLATFORM_JWT_SECRET: "test-platform-secret-0123456789-abcdefghij",
            OTP_PEPPER: "test-otp-pepper-0123456789",
            PAYOUT_ENCRYPTION_KEY: "dGVzdC1wYXlvdXQta2V5LTAxMjM0NTY3ODlhYmNkZWY=",
        },
    },
});
