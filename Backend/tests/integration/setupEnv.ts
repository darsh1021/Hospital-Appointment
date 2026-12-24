import { inject } from "vitest";

// Runs before each test file's imports, so config/env.ts and config/db.ts see the test database.
const url = inject("testDatabaseUrl");
if (!new URL(url).pathname.endsWith("_test")) {
    throw new Error("Refusing to run integration tests against a non-test database");
}
process.env.DATABASE_URL = url;
