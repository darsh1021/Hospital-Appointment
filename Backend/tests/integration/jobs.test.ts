import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import {
    autoCloseSessions,
    cleanUp,
    refreshDoctorStatistics,
    snapshotPlatformMetrics,
} from "../../src/jobs/jobs.js";
import { createApiRouter } from "../../src/routes/index.js";
import { addDays, localDate, toDbDate, zonedTimeToUtc } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/** Background jobs: auto-close at the owner's time, nightly statistics and metrics, clean-up. */

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>;
const TZ = "Asia/Kolkata";
const today = () => localDate(new Date(), TZ);
let code = 0;

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({ apiRouter: createApiRouter({ sms: { send: async () => {} } }) }),
    );
    owner = await login("dr.mehta@clinic.test");
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const login = async (identifier: string) => {
    const r = await http.request("/api/auth/staff/login", {
        method: "POST",
        json: { identifier, password: PASSWORD },
    });
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const platformLogin = async (email: string) => {
    const r = await http.request("/api/platform/auth/login", {
        method: "POST",
        json: { email, password: PASSWORD },
    });
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};

/** An open session that ended at `endMinute` (clinic time) on `date`, with some patients still in it. */
const openSession = async (clinicId: string, doctorId: string, date: string, endMinute: number) => {
    const session = await prisma.queueSession.create({
        data: {
            clinicId,
            doctorId,
            date: toDbDate(date),
            startMinute: endMinute - 120,
            endMinute,
            status: "OPEN",
            startedAt: new Date(),
        },
    });
    const patient = async (name: string) =>
        (await prisma.patient.create({ data: { clinicId, name } })).id;
    const token = async (n: number, status: "BOOKED" | "ARRIVED" | "IN_CONSULTATION" | "SKIPPED") =>
        prisma.token.create({
            data: {
                clinicId,
                sessionId: session.id,
                patientId: await patient(`P${n}-${session.id.slice(-4)}`),
                tokenNumber: n,
                sortKey: n * 1000,
                publicCode: `JOB${String(++code).padStart(3, "0")}`,
                source: "WALK_IN",
                status,
                calledAt: status === "IN_CONSULTATION" ? new Date(Date.now() - 5 * 60_000) : null,
            },
        });
    await token(1, "IN_CONSULTATION");
    await token(2, "ARRIVED");
    await token(3, "BOOKED");
    await token(4, "SKIPPED");
    return session;
};

describe("auto-close forgotten sessions (owner's time)", () => {
    it("closes a session once 'autoCloseAfterMinutes' has passed after its end, like pressing Close", async () => {
        const yesterday = addDays(today(), -1);
        const due = await openSession(fx.skin.id, fx.mehtaDoctor.id, yesterday, 13 * 60);
        // the owner's default is 120 minutes: yesterday 13:00 + 2 h is long past
        const r = await autoCloseSessions(new Date());
        expect(r.closed).toBeGreaterThanOrEqual(1);

        const s = await prisma.queueSession.findUniqueOrThrow({
            where: { id: due.id },
            include: { tokens: true },
        });
        expect(s.status).toBe("CLOSED");
        const byNumber = Object.fromEntries(s.tokens.map((t) => [t.tokenNumber, t.status]));
        expect(byNumber).toEqual({ 1: "COMPLETED", 2: "CANCELLED", 3: "NO_SHOW", 4: "NO_SHOW" });

        const ev = await prisma.queueEvent.findFirstOrThrow({
            where: { sessionId: due.id, type: "SESSION_CLOSE" },
        });
        expect(ev.actorUserId).toBeNull(); // closed by the system
        expect(ev.meta).toMatchObject({ auto: true, noShow: 2, notSeen: 1 });
        const day = await prisma.dailyDoctorStats.findUnique({
            where: { doctorId_date: { doctorId: fx.mehtaDoctor.id, date: toDbDate(yesterday) } },
        });
        expect(day).toMatchObject({ tokensCompleted: 1, noShows: 2 });
    });

    it("leaves sessions alone until their time; respects each owner's setting (null = never)", async () => {
        // ended 30 minutes ago, owner says 60 → not yet
        const now = new Date();
        const endedAgo = (min: number) => {
            const t = new Date(now.getTime() - min * 60_000);
            const local = t.toLocaleTimeString("en-GB", {
                timeZone: TZ,
                hour: "2-digit",
                minute: "2-digit",
            });
            const [h, m] = local.split(":").map(Number);
            return { date: localDate(t, TZ), minute: h * 60 + m };
        };
        const e = endedAgo(30);
        if (e.minute < 150) return; // too close to midnight for this layout
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { autoCloseAfterMinutes: 60 },
        });
        const notYet = await openSession(fx.skin.id, fx.mehtaDoctor.id, e.date, e.minute);
        await autoCloseSessions(now);
        expect(
            (await prisma.queueSession.findUniqueOrThrow({ where: { id: notYet.id } })).status,
        ).toBe("OPEN");
        // 61 minutes later it is due
        await autoCloseSessions(new Date(now.getTime() + 31 * 60_000));
        expect(
            (await prisma.queueSession.findUniqueOrThrow({ where: { id: notYet.id } })).status,
        ).toBe("CLOSED");

        // a clinic whose owner switched auto-close off
        await prisma.clinic.update({
            where: { id: fx.dental.id },
            data: { autoCloseAfterMinutes: null },
        });
        const shahDoc = await prisma.doctor.create({
            data: {
                clinicId: fx.dental.id,
                userId: fx.shah.id,
                displayName: "Dr. Rohan Shah",
                specialty: "Dentistry",
            },
        });
        const never = await openSession(fx.dental.id, shahDoc.id, addDays(today(), -3), 13 * 60);
        await autoCloseSessions(new Date());
        expect(
            (await prisma.queueSession.findUniqueOrThrow({ where: { id: never.id } })).status,
        ).toBe("OPEN");
    });

    it("only the organization owner sets the auto-close time", async () => {
        const riya = await login("riya@clinic.test");
        expect(
            (
                await http.request(`/api/clinics/${fx.skin.id}`, {
                    method: "PATCH",
                    headers: riya,
                    json: { autoCloseAfterMinutes: 30 },
                })
            ).status,
        ).toBe(403);
        const ok = await http.request(`/api/clinics/${fx.skin.id}`, {
            method: "PATCH",
            headers: owner,
            json: { autoCloseAfterMinutes: 90 },
        });
        expect(ok.json.data.clinic.autoCloseAfterMinutes).toBe(90);
        const off = await http.request(`/api/clinics/${fx.skin.id}`, {
            method: "PATCH",
            headers: owner,
            json: { autoCloseAfterMinutes: null },
        });
        expect(off.json.data.clinic.autoCloseAfterMinutes).toBeNull();
    });
});

describe("nightly jobs", () => {
    it("doctor statistics: day summaries and 30-day numbers refreshed", async () => {
        const r = await refreshDoctorStatistics(new Date());
        expect(r.doctors).toBeGreaterThanOrEqual(1);
        expect(
            await prisma.doctorStats.findUnique({ where: { doctorId: fx.mehtaDoctor.id } }),
        ).not.toBeNull();
    });

    it("platform metrics: one row per day (MRR, customers, clinics, tokens); running twice doesn't double-count", async () => {
        const r1 = await snapshotPlatformMetrics(new Date(), today());
        const r2 = await snapshotPlatformMetrics(new Date(), today());
        expect(r2).toEqual(r1);
        const row = await prisma.platformDailyMetrics.findUniqueOrThrow({
            where: { date: toDbDate(today()) },
        });
        expect(row).toMatchObject({
            mrrPaise: 90000n,
            activeOrganizations: 1,
            activeClinics: 2,
            newOrganizations: 1,
        });
        expect(await prisma.platformDailyMetrics.count()).toBe(1);
    });

    it("clean-up: removes one-time codes and sessions older than a week", async () => {
        await prisma.otpChallenge.create({
            data: {
                phone: "+919800000000",
                purpose: "LOGIN",
                codeHash: "x",
                expiresAt: new Date(),
                createdAt: new Date(Date.now() - 8 * 86_400_000),
            },
        });
        const r = await cleanUp(new Date());
        expect(r.otpChallenges).toBe(1);
    });
});

describe("super admin: see and run jobs", () => {
    it("lists jobs with their schedule; only the super admin can run one", async () => {
        const support = await platformLogin("support@platform.test");
        const list = await http.request("/api/platform/jobs", { headers: support });
        expect(list.json.data.jobs.map((j: { name: string }) => j.name)).toEqual([
            "auto-close-sessions",
            "doctor-statistics",
            "platform-metrics",
            "clean-up",
        ]);
        expect(
            (
                await http.request("/api/platform/jobs/clean-up/run", {
                    method: "POST",
                    headers: support,
                })
            ).status,
        ).toBe(403);

        const admin = await platformLogin("superadmin@platform.test");
        const run = await http.request("/api/platform/jobs/clean-up/run", {
            method: "POST",
            headers: admin,
        });
        expect(run.status).toBe(200);
        expect(run.json.data).toMatchObject({ job: "clean-up", ok: true });
        const after = await http.request("/api/platform/jobs", { headers: admin });
        expect(
            after.json.data.jobs.find((j: { name: string }) => j.name === "clean-up").lastRun.ok,
        ).toBe(true);
        expect(
            (await http.request("/api/platform/jobs/nope/run", { method: "POST", headers: admin }))
                .status,
        ).toBe(422);
    });

    it("clinic staff can't reach it", async () => {
        expect((await http.request("/api/platform/jobs", { headers: owner })).status).toBe(401);
    });

    it("zonedTimeToUtc sanity for the auto-close maths", () => {
        expect(zonedTimeToUtc("2026-12-26", 13 * 60, TZ).toISOString()).toBe(
            "2026-12-26T07:30:00.000Z",
        );
    });
});
