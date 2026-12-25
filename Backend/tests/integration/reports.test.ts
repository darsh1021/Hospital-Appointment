import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { createApiRouter } from "../../src/routes/index.js";
import { addDays, localDate, toDbDate, zonedTimeToUtc } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { FEATURE_KEYS, PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/**
 * A known history, then every number checked.
 *
 *  Skin clinic, Dr. Mehta (fee ₹500)
 *    40 days ago   Yogesh: completed, paid UPI ₹500                (outside the default 30-day window)
 *    yesterday     Yogesh: completed (8 min, waited 20), UPI ₹500
 *                  Zara:   completed (12 min, waited 30), UPI ₹500
 *                  Xavier: no-show
 *    today         Anil (walk-in, cash ₹500): completed (10 min, waited 20)
 *                  Bharat (walk-in, unpaid): with the doctor
 *                  Chitra (online, not arrived, unpaid)
 *                  Deepa (walk-in): cancelled
 *  Dental clinic, Dr. Shah (fee ₹300)
 *    today         Ekta (walk-in, card ₹300)
 */

const outbox: SmsMessage[] = [];
let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>;
let riya: Record<string, string>;
let shah: Record<string, string>;
let shahDoctorId = "";

const TZ = "Asia/Kolkata";
const today = () => localDate(new Date(), TZ);
const MIN = 60_000;

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({ sms: { send: async (m) => void outbox.push(m) } }),
        }),
    );

    await prisma.doctor.update({ where: { id: fx.mehtaDoctor.id }, data: { feePaise: 50000 } });
    const shahDoc = await prisma.doctor.create({
        data: {
            clinicId: fx.dental.id,
            userId: fx.shah.id,
            displayName: "Dr. Rohan Shah",
            specialty: "Dentistry",
            feePaise: 30000,
        },
    });
    shahDoctorId = shahDoc.id;
    const allDay = (clinicId: string, doctorId: string) =>
        [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            clinicId,
            doctorId,
            weekday,
            startMinute: 0,
            endMinute: 1440,
        }));
    await prisma.doctorSchedule.createMany({
        data: [...allDay(fx.skin.id, fx.mehtaDoctor.id), ...allDay(fx.dental.id, shahDoctorId)],
    });

    owner = await login("dr.mehta@clinic.test");
    riya = await login("riya@clinic.test");
    shah = await login("dr.shah@clinic.test");

    // ── the past (written directly: these days are over) ──
    const yogesh = await patient("Yogesh", "9877700001");
    const zara = await patient("Zara", "9877700002");
    const xavier = await patient("Xavier", "9877700003");
    await pastToken(
        addDays(today(), -40),
        yogesh,
        1,
        "COMPLETED",
        { arrive: 0, call: 10, done: 18 },
        "UPI",
    );
    await pastToken(
        addDays(today(), -1),
        yogesh,
        1,
        "COMPLETED",
        { arrive: 0, call: 20, done: 28 },
        "UPI",
    );
    await pastToken(
        addDays(today(), -1),
        zara,
        2,
        "COMPLETED",
        { arrive: 0, call: 30, done: 42 },
        "UPI",
    );
    await pastToken(addDays(today(), -1), xavier, 3, "NO_SHOW", null, null);

    // ── today, through the real API ──
    const desk = (
        clinicId: string,
        headers: Record<string, string>,
        body: Record<string, unknown>,
    ) =>
        http.request(`/api/clinics/${clinicId}/tokens`, {
            method: "POST",
            headers,
            json: { start: "00:00", ...body },
        });
    const a = await desk(fx.skin.id, riya, {
        doctorId: fx.mehtaDoctor.id,
        patient: { name: "Anil", phone: "9877700011" },
        payment: { method: "CASH" },
    });
    await desk(fx.skin.id, riya, {
        doctorId: fx.mehtaDoctor.id,
        patient: { name: "Bharat", phone: "9877700012" },
    });
    const chitraPhone = await patientLogin("9877700013");
    await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
        method: "POST",
        headers: chitraPhone,
        json: {
            doctorId: fx.mehtaDoctor.id,
            date: today(),
            start: "00:00",
            patient: { name: "Chitra" },
        },
    });
    const d = await desk(fx.skin.id, riya, {
        doctorId: fx.mehtaDoctor.id,
        patient: { name: "Deepa", phone: "9877700014" },
    });
    await http.request(`/api/clinics/${fx.skin.id}/tokens/${d.json.data.token.id}/cancel`, {
        method: "POST",
        headers: riya,
        json: { reason: "Left" },
    });
    await desk(fx.dental.id, owner, {
        doctorId: shahDoctorId,
        patient: { name: "Ekta", phone: "9877700015" },
        payment: { method: "CARD" },
    });

    // Dr. Mehta sees Anil (10 minutes, after a 20-minute wait), then calls Bharat
    const sessionId = (
        await prisma.token.findUniqueOrThrow({ where: { id: a.json.data.token.id } })
    ).sessionId;
    const q = (action: string) =>
        http.request(`/api/clinics/${fx.skin.id}/queue/sessions/${sessionId}/${action}`, {
            method: "POST",
            headers: owner,
            json: {},
        });
    await q("next");
    await q("next");
    const now = Date.now();
    await prisma.token.update({
        where: { id: a.json.data.token.id },
        data: {
            arrivedAt: new Date(now - 40 * MIN),
            calledAt: new Date(now - 20 * MIN),
            completedAt: new Date(now - 10 * MIN),
        },
    });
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
const patient = async (name: string, phone: string) => {
    const account = await prisma.patientAccount.create({ data: { phone: `+91${phone}` } });
    return (
        await prisma.patient.create({ data: { clinicId: fx.skin.id, accountId: account.id, name } })
    ).id;
};
let codeSeq = 0;
const pastToken = async (
    date: string,
    patientId: string,
    tokenNumber: number,
    status: "COMPLETED" | "NO_SHOW",
    t: { arrive: number; call: number; done: number } | null,
    method: "UPI" | null,
) => {
    const base = zonedTimeToUtc(date, 600, TZ).getTime(); // 10:00 that day
    const session = await prisma.queueSession.upsert({
        where: {
            doctorId_date_startMinute: {
                doctorId: fx.mehtaDoctor.id,
                date: toDbDate(date),
                startMinute: 600,
            },
        },
        create: {
            clinicId: fx.skin.id,
            doctorId: fx.mehtaDoctor.id,
            date: toDbDate(date),
            startMinute: 600,
            endMinute: 780,
            status: "CLOSED",
        },
        update: {},
    });
    const token = await prisma.token.create({
        data: {
            clinicId: fx.skin.id,
            sessionId: session.id,
            patientId,
            tokenNumber,
            sortKey: tokenNumber * 1000,
            publicCode: `PAST${String(++codeSeq).padStart(2, "0")}`,
            source: "WALK_IN",
            status,
            feePaise: 50000,
            bookedAt: new Date(base),
            arrivedAt: t ? new Date(base + t.arrive * MIN) : null,
            calledAt: t ? new Date(base + t.call * MIN) : null,
            completedAt: t ? new Date(base + t.done * MIN) : null,
        },
    });
    if (method) {
        await prisma.payment.create({
            data: {
                clinicId: fx.skin.id,
                tokenId: token.id,
                amountPaise: 50000,
                method,
                status: "PAID",
                paidAt: new Date(base),
            },
        });
    }
};
const get = (path: string, headers: Record<string, string>) => http.request(path, { headers });

// ─────────────────────────────────────────────────────────────────────────────
describe("owner: one clinic", () => {
    it("the last 30 days: patients, revenue, no-shows, sources, payment methods", async () => {
        const r = await get(`/api/clinics/${fx.skin.id}/reports/summary`, owner);
        expect(r.status).toBe(200);
        const d = r.json.data;
        expect(d.range).toMatchObject({
            from: addDays(today(), -29),
            to: today(),
            days: 30,
            clipped: false,
            historyDays: 30,
        });
        expect(d.totals).toMatchObject({
            tokens: 6, // cancelled not counted
            completed: 3,
            noShow: 1,
            cancelled: 1,
            patients: 6,
            newPatients: 5, // Yogesh first came 40 days ago
            returningPatients: 1,
            revenue: { paise: 150000, formatted: "₹1,500" },
            noShowRate: 25,
        });
        expect(d.totals.avgConsultMinutes).toBeCloseTo(10, 1); // (8 + 12 + 10) / 3
        expect(d.totals.avgWaitMinutes).toBeCloseTo(17.5, 1); // (20 + 30 + 20 + Bharat ~0) / 4
        expect(d.bySource).toEqual({ online: 1, walkIn: 5, onlineShare: 16.7 });
        expect(
            d.byPaymentMethod.map((m: { method: string; paise: number }) => [m.method, m.paise]),
        ).toEqual([
            ["UPI", 100000],
            ["CASH", 50000],
        ]);
        expect(d.daily).toHaveLength(30);
        expect(d.daily.at(-1)).toMatchObject({
            date: today(),
            tokens: 3,
            completed: 1,
            revenuePaise: 50000,
            online: 1,
        });
        expect(d.daily.at(-2)).toMatchObject({
            date: addDays(today(), -1),
            tokens: 3,
            completed: 2,
            noShow: 1,
            revenue: "₹1,000",
        });
        expect(d.vsPreviousPeriod).toBeNull(); // the 30 days before are outside the history window
    });

    it("per doctor", async () => {
        const r = await get(`/api/clinics/${fx.skin.id}/reports/summary`, owner);
        expect(r.json.data.doctors).toEqual([
            expect.objectContaining({
                doctor: expect.objectContaining({ displayName: "Dr. Priya Mehta" }),
                tokens: 6,
                completed: 3,
                noShow: 1,
                noShowRate: 25,
                revenue: { paise: 150000, formatted: "₹1,500" },
            }),
        ]);
    });

    it("the owner's history window clips old dates; a longer window shows them and enables comparison", async () => {
        const clipped = await get(
            `/api/clinics/${fx.skin.id}/reports/summary?from=${addDays(today(), -60)}`,
            owner,
        );
        expect(clipped.json.data.range).toMatchObject({
            from: addDays(today(), -29),
            clipped: true,
        });
        expect(clipped.json.data.totals.tokens).toBe(6);

        await http.request(`/api/clinics/${fx.skin.id}`, {
            method: "PATCH",
            headers: owner,
            json: { dashboardHistoryDays: 90 },
        });
        const longer = await get(
            `/api/clinics/${fx.skin.id}/reports/summary?from=${addDays(today(), -60)}`,
            owner,
        );
        expect(longer.json.data.range).toMatchObject({ days: 61, clipped: false });
        expect(longer.json.data.totals).toMatchObject({ tokens: 7, revenue: { paise: 200000 } });

        const month = await get(`/api/clinics/${fx.skin.id}/reports/summary`, owner);
        expect(month.json.data.vsPreviousPeriod.change).toEqual({
            tokens: 500,
            patients: 500,
            newPatients: 400,
            revenue: 200, // Yogesh was the 1 new patient before
        });
        await http.request(`/api/clinics/${fx.skin.id}`, {
            method: "PATCH",
            headers: owner,
            json: { dashboardHistoryDays: 30 },
        });
    });

    it("bad ranges are refused clearly", async () => {
        const r = await get(
            `/api/clinics/${fx.skin.id}/reports/summary?from=${today()}&to=${addDays(today(), -3)}`,
            owner,
        );
        expect(r.status).toBe(422);
        expect(
            (await get(`/api/clinics/${fx.skin.id}/reports/summary?from=26-12-2026`, owner)).status,
        ).toBe(422);
    });

    it("reception and doctors can't see the owner's report", async () => {
        expect((await get(`/api/clinics/${fx.skin.id}/reports/summary`, riya)).status).toBe(403);
        expect((await get(`/api/clinics/${fx.dental.id}/reports/summary`, shah)).status).toBe(403);
        expect((await get(`/api/clinics/${fx.skin.id}/reports/summary`, shah)).status).toBe(404);
    });
});

describe("owner: all clinics together", () => {
    it("totals, each clinic side by side, and the combined days", async () => {
        const r = await get(`/api/organizations/${fx.org.id}/reports/summary`, owner);
        expect(r.status).toBe(200);
        const d = r.json.data;
        expect(d.totals).toMatchObject({
            clinics: 2,
            tokens: 7,
            revenue: { paise: 180000, formatted: "₹1,800" },
        });
        const byName = Object.fromEntries(
            d.clinics.map(
                (c: { clinic: { name: string }; revenue: { paise: number }; share: number }) => [
                    c.clinic.name,
                    c,
                ],
            ),
        );
        expect(byName["Mehta Skin Clinic"]).toMatchObject({
            tokens: 6,
            revenue: { paise: 150000 },
            share: 83.3,
        });
        expect(byName["Mehta Dental Clinic"]).toMatchObject({
            tokens: 1,
            revenue: { paise: 30000 },
            share: 16.7,
        });
        expect(d.daily.at(-1)).toMatchObject({ date: today(), tokens: 4, revenuePaise: 80000 });
    });

    it("clinic-only staff can't see it", async () => {
        expect((await get(`/api/organizations/${fx.org.id}/reports/summary`, riya)).status).toBe(
            404,
        );
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("reception: today at the desk", () => {
    it("who is where, money taken today (and by me), and who still has to pay", async () => {
        const r = await get(`/api/clinics/${fx.skin.id}/reports/today`, riya);
        expect(r.status).toBe(200);
        const d = r.json.data;
        expect(d.date).toBe(today());
        expect(d.tokens).toEqual({
            total: 3,
            notArrived: 1, // Chitra booked online
            waiting: 0,
            withDoctor: 1, // Bharat
            skipped: 0,
            completed: 1, // Anil
            noShow: 0,
            cancelled: 1, // Deepa
        });
        expect(d.collectedToday).toMatchObject({
            total: { paise: 50000 },
            byYou: { paise: 50000 },
        });
        expect(d.collectedToday.byMethod).toEqual([
            expect.objectContaining({ method: "CASH", paise: 50000, payments: 1 }),
        ]);
        expect(d.unpaid.count).toBe(2);
        expect(d.unpaid.total.paise).toBe(100000);
        expect(d.unpaid.tokens.map((t: { patientName: string }) => t.patientName).sort()).toEqual([
            "Bharat",
            "Chitra",
        ]);
        expect(d.sessions[0]).toMatchObject({
            doctor: { displayName: "Dr. Priya Mehta" },
            tokensBooked: 3,
        });
    });

    it("after Bharat pays by UPI: collected goes up, unpaid goes down", async () => {
        const before = await get(`/api/clinics/${fx.skin.id}/reports/today`, riya);
        const bharat = before.json.data.unpaid.tokens.find(
            (t: { patientName: string }) => t.patientName === "Bharat",
        );
        await http.request(`/api/clinics/${fx.skin.id}/tokens/${bharat.tokenId}/payments`, {
            method: "POST",
            headers: riya,
            json: { method: "UPI" },
        });
        const after = (await get(`/api/clinics/${fx.skin.id}/reports/today`, riya)).json.data;
        expect(after.collectedToday.total.paise).toBe(100000);
        expect(after.unpaid).toMatchObject({ count: 1, total: { paise: 50000 } });
    });

    it("the owner sees it too; a doctor-only user doesn't", async () => {
        expect((await get(`/api/clinics/${fx.skin.id}/reports/today`, owner)).status).toBe(200);
        expect((await get(`/api/clinics/${fx.dental.id}/reports/today`, shah)).status).toBe(403);
    });
});

describe("doctor: my day", () => {
    it("my sessions today, done and waiting, my times, the last 7 days", async () => {
        const r = await get(`/api/clinics/${fx.skin.id}/reports/my-day`, owner); // Dr. Mehta is also a doctor
        expect(r.status).toBe(200);
        const d = r.json.data;
        expect(d.sessions).toEqual([
            expect.objectContaining({
                start: "00:00",
                status: "OPEN",
                tokens: 3,
                completed: 1,
                notArrived: 1,
            }),
        ]);
        expect(d.totals.completed).toBe(1);
        expect(d.totals.avgConsultMinutes).toBeCloseTo(10, 1);
        expect(d.last7Days).toHaveLength(7);
        expect(d.last7Days.at(-2)).toEqual({
            date: addDays(today(), -1),
            tokens: 3,
            completed: 2,
            noShow: 1,
        });
    });

    it("another day; Dr. Shah sees only his own", async () => {
        const y = await get(
            `/api/clinics/${fx.skin.id}/reports/my-day?date=${addDays(today(), -1)}`,
            owner,
        );
        expect(y.json.data.sessions[0]).toMatchObject({
            status: "CLOSED",
            completed: 2,
            noShow: 1,
        });
        const s = await get(`/api/clinics/${fx.dental.id}/reports/my-day`, shah);
        expect(s.json.data.sessions).toEqual([expect.objectContaining({ tokens: 1 })]);
    });

    it("a receptionist has no 'my day'", async () => {
        expect((await get(`/api/clinics/${fx.skin.id}/reports/my-day`, riya)).status).toBe(403);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("advanced reports (plan feature)", () => {
    it("peak hours: when patients are actually seen", async () => {
        const r = await get(`/api/clinics/${fx.skin.id}/reports/peak-hours`, owner);
        expect(r.status).toBe(200);
        expect(r.json.data.grid).toHaveLength(7);
        expect(r.json.data.grid[0].hours).toHaveLength(24);
        const seen = r.json.data.byHour.reduce(
            (s: number, h: { patients: number }) => s + h.patients,
            0,
        );
        expect(seen).toBe(4); // Yogesh + Zara yesterday, Anil + Bharat today
        expect(r.json.data.busiestHours.length).toBeGreaterThan(0);
    });

    it("CSV export for Excel, with spreadsheet-formula names neutralised", async () => {
        await prisma.patient.updateMany({
            where: { name: "Zara" },
            data: { name: '=HYPERLINK("http://evil")' },
        });
        const r = await get(`/api/clinics/${fx.skin.id}/reports/export.csv`, owner);
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toMatch(/text\/csv/);
        expect(r.headers.get("content-disposition")).toMatch(
            /attachment; filename="tokens_.*\.csv"/,
        );
        const lines = r.text
            .replace(/^\uFEFF/, "")
            .trim()
            .split("\r\n");
        expect(lines[0]).toMatch(/^Date,Session,Doctor,Token,Patient,Mobile/);
        expect(lines).toHaveLength(1 + 7); // header + 7 tokens in the last 30 days (incl. cancelled)
        expect(r.text).toContain("'=HYPERLINK");
        expect(r.text).toContain("+919877700011");
    });

    it("without the plan feature: blocked, but the basic summary still works", async () => {
        await prisma.plan.update({
            where: { code: "clinic-2" },
            data: { featureKeys: FEATURE_KEYS.filter((k) => k !== "ADVANCED_REPORTS") },
        });
        const r = await get(`/api/clinics/${fx.skin.id}/reports/peak-hours`, owner);
        expect(r.status).toBe(403);
        expect(r.json.error).toMatchObject({
            code: "FEATURE_NOT_IN_PLAN",
            details: { feature: "ADVANCED_REPORTS" },
        });
        expect((await get(`/api/clinics/${fx.skin.id}/reports/export.csv`, owner)).status).toBe(
            403,
        );
        expect((await get(`/api/clinics/${fx.skin.id}/reports/summary`, owner)).status).toBe(200);
        await prisma.plan.update({
            where: { code: "clinic-2" },
            data: { featureKeys: [...FEATURE_KEYS] },
        });
    });
});
