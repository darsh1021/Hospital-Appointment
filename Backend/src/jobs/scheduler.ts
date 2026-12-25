import { prisma } from "../config/db.js";
import { logger } from "../utils/logger.js";
import { DEFAULT_TZ, localDate, localMinuteOfDay } from "../utils/time.js";
import { JOBS, type JobName, type JobResult } from "./jobs.js";

/**
 * Runs the background jobs inside the server process: auto-close every 5 minutes, the nightly
 * jobs once a day after 02:30 India time. With several servers, a database lock makes sure each
 * run happens on one server only (the others skip it).
 */

const TICK_MS = 5 * 60_000;
const NIGHTLY_AT_MINUTE = 2 * 60 + 30; // 02:30 IST
const NIGHTLY: JobName[] = ["doctor-statistics", "platform-metrics", "clean-up"];

export type JobStatus = {
    name: JobName;
    schedule: string;
    description: string;
    running: boolean;
    lastRun: {
        startedAt: Date;
        finishedAt: Date;
        ok: boolean;
        result?: JobResult;
        error?: string;
    } | null;
};

const status = new Map<JobName, JobStatus>(
    (Object.keys(JOBS) as JobName[]).map((name) => [
        name,
        {
            name,
            schedule: JOBS[name].schedule,
            description: JOBS[name].description,
            running: false,
            lastRun: null,
        },
    ]),
);

/** Stable number for a job's database lock. */
const lockKey = (name: string) =>
    [...`job:${name}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7);

/**
 * Run one job now. Returns null if it is already running (here or on another server).
 * The lock is held by a transaction for as long as the job runs, and released if the server dies.
 */
export const runJob = async (name: JobName, now = new Date()): Promise<JobStatus["lastRun"]> => {
    const st = status.get(name)!;
    if (st.running) return null;
    st.running = true;
    const startedAt = new Date();
    try {
        const result = await prisma.$transaction(
            async (tx) => {
                const [{ got }] = await tx.$queryRaw<
                    { got: boolean }[]
                >`SELECT pg_try_advisory_xact_lock(${lockKey(name)}) AS got`;
                if (!got) return null;
                return JOBS[name].run(now);
            },
            { timeout: 10 * 60_000, maxWait: 10_000 },
        );
        if (result === null) return null;
        st.lastRun = { startedAt, finishedAt: new Date(), ok: true, result };
        if (Object.values(result).some((v) => typeof v === "number" && v > 0))
            logger.info("job finished", { job: name, ...result });
    } catch (err) {
        st.lastRun = {
            startedAt,
            finishedAt: new Date(),
            ok: false,
            error: (err as Error).message,
        };
        logger.error("job failed", { job: name, err });
    } finally {
        st.running = false;
    }
    return st.lastRun;
};

export const jobStatuses = () => [...status.values()];

/** Start the timers. Returns a stop function (used on shutdown). */
export const startScheduler = () => {
    let nightlyRanFor: string | null = null;
    const tick = async () => {
        const now = new Date();
        await runJob("auto-close-sessions", now);
        const today = localDate(now, DEFAULT_TZ);
        if (nightlyRanFor !== today && localMinuteOfDay(now, DEFAULT_TZ) >= NIGHTLY_AT_MINUTE) {
            nightlyRanFor = today;
            for (const job of NIGHTLY) await runJob(job, now);
        }
    };
    const first = setTimeout(() => void tick(), 30_000); // let the server finish starting
    const timer = setInterval(() => void tick(), TICK_MS);
    timer.unref();
    first.unref();
    logger.info("background jobs scheduled", { autoClose: "every 5 min", nightly: "02:30 IST" });
    return () => {
        clearTimeout(first);
        clearInterval(timer);
    };
};
