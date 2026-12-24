import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "dotenv";
import type { TestProject } from "vitest/node";
import { PrismaClient } from "../../generated/prisma/client.js";

/**
 * Once per run: derive the TEST database from .env's DATABASE_URL (same server, database name
 * "<name>_test"), create it if missing, apply all migrations, and hand the URL to the test files.
 * The dev database is never touched.
 */
export default async function setup(project: TestProject) {
    const devUrl = process.env.TEST_DATABASE_URL ?? parse(readFileSync(".env")).DATABASE_URL;
    if (!devUrl) throw new Error("DATABASE_URL missing in .env (or set TEST_DATABASE_URL)");

    const url = new URL(devUrl);
    const devName = url.pathname.slice(1);
    const testName = devName.endsWith("_test") ? devName : `${devName}_test`;
    url.pathname = `/${testName}`;
    const testUrl = url.toString();

    const admin = new URL(devUrl);
    admin.pathname = "/postgres";
    const client = new PrismaClient({ datasourceUrl: admin.toString() });
    try {
        const rows = await client.$queryRaw<
            { n: number }[]
        >`SELECT 1 AS n FROM pg_database WHERE datname = ${testName}`;
        if (rows.length === 0)
            await client.$executeRawUnsafe(`CREATE DATABASE "${testName.replace(/"/g, "")}"`);
    } catch (e) {
        throw new Error(
            `Can't reach Postgres for integration tests (is Docker running?): ${(e as Error).message
                .split("\n")
                .map((l) => l.trim())
                .filter(Boolean)
                .pop()}`,
        );
    } finally {
        await client.$disconnect();
    }

    execSync("npx prisma migrate deploy", {
        env: { ...process.env, DATABASE_URL: testUrl },
        stdio: "pipe",
    });
    project.provide("testDatabaseUrl", testUrl);
}

declare module "vitest" {
    export interface ProvidedContext {
        testDatabaseUrl: string;
    }
}
