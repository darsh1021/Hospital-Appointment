import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { queueEvents, type QueueChange } from "../../src/realtime/queue-events.js";
import { createApiRouter } from "../../src/routes/index.js";
import { localDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/**
 * A whole clinic day on one session: walk-ins and an online booking, the doctor working through
 * them, an absent patient skipped twice and recalled, a lunch break, check-in, a double tap,
 * and closing the session, checking what staff and patients see at each step.
 */

const outbox: SmsMessage[] = [];
const changes: QueueChange[] = [];
let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let doctor: Record<string, string>; // Dr. Mehta: owner and the doctor of this session
let riya: Record<string, string>; // receptionist
let patient: Record<string, string>; // the online patient (Esha)
let sessionId = "";
let pauseTested = false;
const tok: Record<string, { id: string; tokenNumber: number; publicCode: string }> = {};

const TZ = "Asia/Kolkata";
const today = () => localDate(new Date(), TZ);

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({ sms: { send: async (m) => void outbox.push(m) } }),
        }),
    );
    queueEvents.onChange((c) => changes.push(c));

    await prisma.doctor.update({
        where: { id: fx.mehtaDoctor.id },
        data: { feePaise: 50000, defaultServiceSec: 480 },
    });
    await prisma.doctorSchedule.createMany({
        data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            clinicId: fx.skin.id,
            doctorId: fx.mehtaDoctor.id,
            weekday,
            startMinute: 0,
            endMinute: 1440,
        })),
    });
    doctor = await staffLogin("dr.mehta@clinic.test");
    riya = await staffLogin("riya@clinic.test");
    patient = await patientLogin("9855500005");

    // Walk-ins A, B, C, D (at the clinic) and Esha, booked online (not here yet)
    for (const [key, name, phone] of [
        ["A", "Anil", "9855500001"],
        ["B", "Bharat", "9855500002"],
        ["C", "Chitra", "9855500003"],
        ["D", "Deepa", "9855500004"],
    ]) {
        const r = await http.request(`/api/clinics/${fx.skin.id}/tokens`, {
            method: "POST",
            headers: riya,
            json: { doctorId: fx.mehtaDoctor.id, start: "00:00", patient: { name, phone } },
        });
        tok[key] = r.json.data.token;
    }
    const online = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
        method: "POST",
        headers: patient,
        json: {
            doctorId: fx.mehtaDoctor.id,
            date: today(),
            start: "00:00",
            patient: { name: "Esha" },
        },
    });
    tok.E = online.json.data.token;
    sessionId = tok.A
        ? (await prisma.token.findUniqueOrThrow({ where: { id: tok.A.id } })).sessionId
        : "";
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const staffLogin = async (identifier: string) => {
    const r = await http.request("/api/auth/staff/login", {
        method: "POST",
        json: { identifier, password: PASSWORD },
    });
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const patientLogin = async (phone: string) => {
    const req = await http.request("/api/auth/patient/otp/request", {
        method: "POST",
        json: { phone },
    });
    const ver = await http.request("/api/auth/patient/otp/verify", {
        method: "POST",
        json: { challengeId: req.json.data.challengeId, code: outbox.at(-1)!.vars.code },
    });
    return { authorization: `Bearer ${ver.json.data.accessToken}` };
};
const q = (action = "", headers = doctor, json?: unknown) =>
    http.request(
        `/api/clinics/${fx.skin.id}/queue/sessions/${sessionId}${action ? `/${action}` : ""}`,
        {
            method: action ? "POST" : "GET",
            headers,
            json: action ? (json ?? {}) : undefined,
        },
    );
const numbers = (list: { tokenNumber: number }[]) => list.map((x) => x.tokenNumber);
const live = (key: string) =>
    http.request(`/api/patient/tokens/${tok[key].id}/live`, { headers: patient });

// ─────────────────────────────────────────────────────────────────────────────
describe("before the doctor starts", () => {
    it("the line is in booking order, with positions and estimated times", async () => {
        const r = await q();
        expect(r.status).toBe(200);
        expect(r.json.data.session).toMatchObject({
            status: "SCHEDULED",
            servedCount: 0,
            avgConsultMinutes: 8,
        });
        expect(r.json.data.current).toBeNull();
        expect(numbers(r.json.data.waiting)).toEqual([1, 2, 3, 4, 5]);
        expect(r.json.data.waiting.map((w: { atClinic: boolean }) => w.atClinic)).toEqual([
            true,
            true,
            true,
            true,
            false,
        ]);
        const etas = r.json.data.waiting.map((w: { eta: { expectedAt: string } }) =>
            new Date(w.eta.expectedAt).getTime(),
        );
        expect([...etas].sort((a, b) => a - b)).toEqual(etas); // later in line = later time
        expect(r.json.data.waiting[0].eta.state).toBe("WAITING_FOR_DOCTOR");
    });
});

describe("the doctor works through the line", () => {
    it("Next starts the session and calls the first patient", async () => {
        const r = await q("next");
        expect(r.status).toBe(200);
        expect(r.json.data.session.status).toBe("OPEN");
        expect(r.json.data.current).toMatchObject({ tokenNumber: 1, patientName: "Anil" });
        expect(numbers(r.json.data.waiting)).toEqual([2, 3, 4, 5]);
    });

    it("a stale double tap is refused instead of skipping a patient", async () => {
        const r = await q("next", doctor, { expectedCurrentTokenId: null });
        expect(r.status).toBe(409);
        expect(r.json.error.code).toBe("QUEUE_CHANGED");
    });

    it("Next finishes Anil (records his consultation time) and calls Bharat", async () => {
        // pretend Anil was with the doctor for 7 minutes
        await prisma.token.update({
            where: { id: tok.A.id },
            data: { calledAt: new Date(Date.now() - 7 * 60_000) },
        });
        const r = await q("next", doctor, { expectedCurrentTokenId: tok.A.id });
        expect(r.json.data.current).toMatchObject({ tokenNumber: 2 });
        expect(r.json.data.session.servedCount).toBe(1);
        expect(r.json.data.done.completed).toBe(1);
        const ev = await prisma.queueEvent.findFirstOrThrow({
            where: { tokenId: tok.A.id, type: "TOKEN_COMPLETED" },
        });
        expect((ev.meta as { serviceSec: number }).serviceSec).toBeGreaterThanOrEqual(419);
    });

    it("two taps at the same moment: exactly one moves the queue", async () => {
        const [a, b] = await Promise.all([
            q("next", doctor, { expectedCurrentTokenId: tok.B.id }),
            q("next", doctor, { expectedCurrentTokenId: tok.B.id }),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        const ok = a.status === 200 ? a : b;
        expect(ok.json.data.current.tokenNumber).toBe(3); // Chitra, not Deepa
    });
});

describe("a patient who isn't there when called", () => {
    it("Skip pushes Chitra back 3 places and calls the next patient", async () => {
        const r = await q("skip", riya, { expectedCurrentTokenId: tok.C.id });
        expect(r.status).toBe(200);
        expect(r.json.data.current.tokenNumber).toBe(4); // Deepa
        expect(numbers(r.json.data.waiting)).toEqual([5, 3]); // Esha (booked), then Chitra
        expect(r.json.data.waiting[1]).toMatchObject({ status: "SKIPPED", skipCount: 1 });
    });

    it("the online patient sees her position and time, but no one's name", async () => {
        const r = await live("E");
        expect(r.status).toBe(200);
        expect(r.json.data).toMatchObject({
            clinic: { name: "Mehta Skin Clinic" },
            token: { tokenNumber: 5, status: "BOOKED" },
            nowServing: 4,
            patientsAhead: 0,
            message: "You are next.",
        });
        expect(r.json.data.eta.waitMinutes).toBeGreaterThanOrEqual(0);
        expect(r.text).not.toMatch(/Deepa|Chitra|Anil|Bharat/);
    });

    it("…and by the tracking link, unless the owner turns that off", async () => {
        const pub = await http.request(`/api/public/track/${tok.E.publicCode}`);
        expect(pub.json.data).toMatchObject({ nowServing: 4, token: { tokenNumber: 5 } });

        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { publicTrackingEnabled: false },
        });
        const off = await http.request(`/api/public/track/${tok.E.publicCode}`);
        expect(off.status).toBe(403);
        expect(off.json.error.details).toEqual({ loginRequired: true });
        expect((await live("E")).status).toBe(200); // the logged-in patient still sees it
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { publicTrackingEnabled: true },
        });
    });

    it("Esha isn't checked in, so Next skips over her to Chitra's second chance", async () => {
        const r = await q("next");
        expect(r.json.data.current.tokenNumber).toBe(3); // Chitra again (skipped once)
    });

    it("skipped twice: Chitra leaves the line until recalled", async () => {
        const r = await q("skip");
        expect(r.json.data.current).toBeNull(); // only Esha is left, and she isn't here
        expect(r.json.data.leftTheLine.map((x: { tokenNumber: number }) => x.tokenNumber)).toEqual([
            3,
        ]);
        const c = await http.request(`/api/patient/tokens/${tok.C.id}/live`, { headers: patient });
        expect(c.status).toBe(404); // not Esha's token
    });

    it("Chitra comes back: recalled to the front of the line", async () => {
        const r = await q("recall", riya, { tokenId: tok.C.id });
        expect(r.json.data.waiting[0]).toMatchObject({ tokenNumber: 3, status: "ARRIVED" });
        const next = await q("next");
        expect(next.json.data.current.tokenNumber).toBe(3);
    });
});

describe("lunch break", () => {
    it("pausing stops the queue and tells waiting patients when the doctor is back", async () => {
        const until = new Date(Date.now() + 45 * 60_000);
        const hhmm = until.toLocaleTimeString("en-GB", {
            timeZone: TZ,
            hour: "2-digit",
            minute: "2-digit",
        });
        const nowHhmm = new Date().toLocaleTimeString("en-GB", {
            timeZone: TZ,
            hour: "2-digit",
            minute: "2-digit",
        });
        if (hhmm <= nowHhmm) return; // within 45 min of midnight: "back at" would be tomorrow
        pauseTested = true;
        const r = await q("pause", doctor, { reason: "Lunch", until: hhmm });
        expect(r.status).toBe(200);
        expect(r.json.data.session).toMatchObject({
            status: "PAUSED",
            onBreak: { reason: "Lunch" },
        });

        expect((await q("next")).json.error.message).toMatch(/paused/);
        const e = await live("E");
        expect(e.json.data.session.onBreak).toMatchObject({ reason: "Lunch" });
        expect(e.json.data.eta.state).toBe("ON_BREAK");

        const resumed = await q("resume");
        expect(resumed.json.data.session).toMatchObject({ status: "OPEN", onBreak: null });
    });
});

describe("check-in and the end of the day", () => {
    it("Esha arrives and is checked in at the desk; Next calls her", async () => {
        await q("complete"); // Chitra done
        const c = await http.request(`/api/clinics/${fx.skin.id}/tokens/${tok.E.id}/check-in`, {
            method: "POST",
            headers: riya,
            json: { payment: { method: "UPI" } },
        });
        expect(c.json.data.token).toMatchObject({ status: "ARRIVED", payment: { status: "PAID" } });
        const r = await q("next");
        expect(r.json.data.current.tokenNumber).toBe(5);
        expect((await live("E")).json.data.message).toBe("It's your turn. Please go in.");
    });

    it("another doctor can't run Dr. Mehta's session; staff of another clinic can't see it", async () => {
        const other = await prisma.user.create({
            data: {
                name: "Dr. Other",
                email: "other@clinic.test",
                passwordHash: (await prisma.user.findUniqueOrThrow({ where: { id: fx.riya.id } }))
                    .passwordHash,
            },
        });
        await prisma.membership.create({
            data: { userId: other.id, clinicId: fx.skin.id, role: "DOCTOR" },
        });
        await prisma.doctor.create({
            data: {
                clinicId: fx.skin.id,
                userId: other.id,
                displayName: "Dr. Other",
                specialty: "Skin",
            },
        });
        const otherDoc = await staffLogin("other@clinic.test");
        expect((await q("next", otherDoc)).status).toBe(403);

        const shah = await staffLogin("dr.shah@clinic.test");
        expect((await q("", shah)).status).toBe(404);
    });

    it("closing finishes the current patient, marks no-shows, and updates the day's numbers", async () => {
        // one more online booking who never comes
        const late = await patientLogin("9855500006");
        const nb = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
            method: "POST",
            headers: late,
            json: {
                doctorId: fx.mehtaDoctor.id,
                date: today(),
                start: "00:00",
                patient: { name: "Farhan" },
            },
        });
        expect(nb.status).toBe(201);

        const r = await q("close");
        expect(r.json.data.session.status).toBe("CLOSED");
        expect(r.json.data.current).toBeNull();
        expect(r.json.data.waiting).toEqual([]);
        expect(r.json.data.done).toMatchObject({ completed: 5, noShow: 1 });

        const day = await prisma.dailyDoctorStats.findUniqueOrThrow({
            where: {
                doctorId_date: {
                    doctorId: fx.mehtaDoctor.id,
                    date: new Date(`${today()}T00:00:00Z`),
                },
            },
        });
        expect(day).toMatchObject({
            tokensIssued: 6,
            tokensCompleted: 5,
            noShows: 1,
            onlineTokens: 2,
            walkInTokens: 4,
        });
        // only Esha paid (UPI at check-in); the walk-ins haven't paid yet
        expect(day.revenuePaise).toBe(50000n);
    });

    it("after closing nothing more can happen", async () => {
        expect((await q("next")).status).toBe(409);
        expect((await q("close")).status).toBe(409);
    });

    it("every step was announced for the live screens", async () => {
        const actions = new Set(
            changes.filter((c) => c.sessionId === sessionId).map((c) => c.action),
        );
        const expected = [
            "BOOKED",
            "STARTED",
            "CALLED",
            "COMPLETED",
            "SKIPPED",
            "RECALLED",
            "CHECKED_IN",
            "CLOSED",
        ];
        if (pauseTested) expected.push("PAUSED", "RESUMED");
        for (const a of expected) {
            expect(actions).toContain(a);
        }
    });
});
