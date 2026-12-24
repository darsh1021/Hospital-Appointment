import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["tests/**/*.test.ts"],
        exclude: ["tests/integration/**", "node_modules/**"], // npm run test:integration
        environment: "node",
        // Throwaway values so tests never depend on (or leak) the real .env
        env: {
            NODE_ENV: "test",
            DATABASE_URL: "postgresql://test:test@localhost:5433/test",
            JWT_SECRET: "test-jwt-secret-0123456789-abcdefghijklmnop",
            PLATFORM_JWT_SECRET: "test-platform-secret-0123456789-abcdefghij",
            OTP_PEPPER: "test-otp-pepper-0123456789",
        },
    },
});
