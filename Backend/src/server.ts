import { createApp } from "./app.js";
import { createApiRouter } from "./routes/index.js";
import { env } from "./config/env.js";
import { prisma } from "./config/db.js";
import { initDb } from "./database/initDb.js";
import { startScheduler } from "./jobs/scheduler.js";
import { createRealtime } from "./realtime/socket.server.js";
import { logger } from "./utils/logger.js";

/**
 * Process entry point: connect + seed the database, start HTTP and live updates (socket.io,
 * src/realtime), shut down cleanly.
 *
 * API routes: src/routes/index.ts mounts every feature module (src/modules/*).
 */
const start = async () => {
    await initDb();

    const app = createApp({
        apiRouter: createApiRouter(),
        checkDatabase: async () => {
            await prisma.$queryRaw`SELECT 1`;
        },
    });

    const server = app.listen(env.PORT, () => {
        logger.info("server listening", { port: env.PORT, env: env.NODE_ENV });
    });
    const realtime = createRealtime(server, { corsOrigins: env.CORS_ORIGINS });
    const stopJobs = env.JOBS_ENABLED ? startScheduler() : () => {};

    // Finish in-flight requests, then close the DB pool (deploys and Ctrl+C).
    const shutdown = (signal: string) => {
        logger.info("shutting down", { signal });
        stopJobs();
        // Live sockets first (they keep the HTTP server open), then requests, then the DB pool
        realtime
            .close()
            .catch(() => {})
            .finally(() => server.close(() => prisma.$disconnect().finally(() => process.exit(0))));
        setTimeout(() => process.exit(1), 10_000).unref(); // don't hang forever on stuck connections
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
};

process.on("unhandledRejection", (reason) =>
    logger.error("unhandled promise rejection", { err: reason }),
);

start().catch((err) => {
    logger.error("startup failed", { err });
    process.exit(1);
});
