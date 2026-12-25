import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { addDays, localDate, localMinuteOfDay, toDbDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

const outbox: SmsMessage[] = [];
let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let riya: Record<string, string>; // skin clinic receptionist
let owner: Record<string, string>;
let rahul: Record<string, string>; // a patient, logged in by OTP
let dentalDoctorId = "";

const TZ = "Asia/Kolkata";
const today = () => localDate(new Date(), TZ);
const ALL_DAY = [0, 1, 2, 3, 4, 5, 6];

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({ sms: { send: async (m) => void outbox.push(m) } }),
        }),
    );

    // Dr. Mehta (skin): one all-day session every day, so tests never depend on the clock. Fee ₹500.
    await prisma.doctor.update({ where: { id: fx.mehtaDoctor.id }, data: { feePaise: 50000 } });
    await prisma.doctorSchedule.createMany({
        data: ALL_DAY.map((weekday) => ({
            clinicId: fx.skin.id,
            doctorId: fx.mehtaDoctor.id,
            weekday,
            startMinute: 0,
            endMinute: 1440,
            label: "All day",
        })),
    });
    // Dr. Shah (dental): all-day shift capped at 2 tokens, fee ₹300
    const shah = await prisma.doctor.create({
        data: {
            clinicId: fx.dental.id,
            userId: fx.shah.id,
            displayName: "Dr. Rohan Shah",
            specialty: "Dentistry",
            feePaise: 30000,
        },
    });
    dentalDoctorId = shah.id;
    await prisma.doctorSchedule.createMany({
        data: ALL_DAY.map((weekday) => ({
            clinicId: fx.dental.id,
            doctorId: shah.id,
            weekday,
            startMinute: 0,
            endMinute: 1440,
            maxTokens: 2,
        })),
    });

    riya = await staffLogin("riya@clinic.test");
    owner = await staffLogin("dr.mehta@clinic.test");
    rahul = await patientLogin("9876543210");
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
    await prisma.otpChallenge.updateMany({
        data: { ip: null, createdAt: new Date(Date.now() - 3_600_000) },
    });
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
const call = (method: string, path: string, headers: Record<string, string>, json?: unknown) =>
    http.request(path, { method, headers, json });
const bookOnline = (headers: Record<string, string>, body: Record<string, unknown>) =>
    call("POST", "/api/public/clinics/mehta-skin-clinic/bookings", headers, {
        doctorId: fx.mehtaDoctor.id,
        date: today(),
        start: "00:00",
        ...body,
    });
const bookAtDesk = (
    clinicId: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
) =>
    call("POST", `/api/clinics/${clinicId}/tokens`, headers, {
        date: today(),
        start: "00:00",
        ...body,
    });

// ─────────────────────────────────────────────────────────────────────────────
describe("the clinic's public page", () => {
    it("shows the clinic, its doctors and their week, and the booking form; no login needed", async () => {
        const r = await http.request("/api/public/clinics/mehta-skin-clinic");
        expect(r.status).toBe(200);
        expect(r.json.data.clinic).toMatchObject({ name: "Mehta Skin Clinic", timezone: TZ });
        expect(r.json.data.booking).toMatchObject({
            available: true,
            opensAt: "00:00",
            dates: [today()],
        });
        expect(r.json.data.doctors[0]).toMatchObject({
            displayName: "Dr. Priya Mehta",
            fee: "₹500",
        });
        expect(r.json.data.doctors[0].week).toHaveLength(7);
        expect(r.text).not.toMatch(/riya@clinic|\+9190000/); // no staff details
    });

    it("lists today's sessions with a status", async () => {
        const r = await http.request("/api/public/clinics/mehta-skin-clinic/availability");
        expect(r.json.data.date).toBe(today());
        expect(r.json.data.doctors[0].sessions).toEqual([
            expect.objectContaining({
                start: "00:00",
                end: "24:00",
                fee: "₹500",
                status: "OPEN",
                remaining: null,
            }),
        ]);
    });

    it("unknown clinic → 404", async () => {
        expect((await http.request("/api/public/clinics/no-such-clinic")).status).toBe(404);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("patients booking online", () => {
    let rahulPatientId = "";

    it("needs an OTP login", async () => {
        expect((await bookOnline({}, { patient: { name: "Rahul Sharma" } })).status).toBe(401);
    });

    it("books token #1 with a tracking code; fee is due at the clinic", async () => {
        const r = await bookOnline(rahul, { patient: { name: "Rahul Sharma", gender: "MALE" } });
        expect(r.status).toBe(201);
        const t = r.json.data.token;
        expect(t).toMatchObject({
            tokenNumber: 1,
            status: "BOOKED",
            source: "ONLINE",
            date: today(),
            clinic: { name: "Mehta Skin Clinic" },
            doctor: { displayName: "Dr. Priya Mehta" },
            patient: { name: "Rahul Sharma" },
            fee: { feePaise: 50000, fee: "₹500" },
            payment: { status: "UNPAID", duePaise: 50000 },
        });
        expect(t.publicCode).toMatch(/^[A-Z2-9]{6}$/);
        expect(t.trackPath).toBe(`/track/${t.publicCode}`);
        expect(t.patient).not.toHaveProperty("phone");
        rahulPatientId = t.patient.id;
    });

    it("one live token per patient per session; a family member books separately", async () => {
        const again = await bookOnline(rahul, { patient: { patientId: rahulPatientId } });
        expect(again.status).toBe(409);
        expect(again.json.error.message).toBe(
            "A patient named Rahul Sharma is already booked in this session (token #1) on this mobile number. Use a different name if this is someone else.",
        );
        // typing the same name again as a "new" family member is the same person, not a second token
        const sameName = await bookOnline(rahul, { patient: { name: "rahul  sharma " } });
        expect(sameName.status).toBe(409);
        expect(sameName.json.error.details).toMatchObject({
            reason: "ALREADY_BOOKED",
            tokenNumber: 1,
        });
        expect(again.json.error).toMatchObject({ details: { tokenNumber: 1 } });

        const anaya = await bookOnline(rahul, {
            patient: { name: "Anaya Sharma", gender: "FEMALE", dob: "2018-04-02" },
        });
        expect(anaya.json.data.token).toMatchObject({
            tokenNumber: 2,
            patient: { name: "Anaya Sharma" },
        });
    });

    it("the clinic's required form fields must be answered (and are saved on the profile)", async () => {
        await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
            label: "Address",
            type: "TEXT",
            required: true,
        });
        const missing = await bookOnline(rahul, { patient: { name: "Kabir Sharma" } });
        expect(missing.status).toBe(422);
        expect(missing.json.error.details).toEqual({ "answers.address": "Address is required" });

        const ok = await bookOnline(rahul, {
            patient: { name: "Kabir Sharma" },
            answers: { address: "12 MG Road, Pune" },
        });
        expect(ok.status).toBe(201);
        const p = await prisma.patient.findUniqueOrThrow({
            where: { id: ok.json.data.token.patient.id },
        });
        expect(p.customData).toEqual({ address: "12 MG Road, Pune" });
        await prisma.formField.updateMany({
            where: { clinicId: fx.skin.id },
            data: { isActive: false },
        });
    });

    it("the patient sees their tokens across clinics, and cancels one before being called", async () => {
        const mine = await call("GET", "/api/patient/tokens", rahul);
        expect(mine.json.data.tokens.map((t: { tokenNumber: number }) => t.tokenNumber)).toEqual([
            1, 2, 3,
        ]);

        const kabir = mine.json.data.tokens[2];
        const cancel = await call("POST", `/api/patient/tokens/${kabir.id}/cancel`, rahul, {
            reason: "Feeling better",
        });
        expect(cancel.status).toBe(200);
        expect(cancel.json.data.token).toMatchObject({
            status: "CANCELLED",
            cancelReason: "Feeling better",
        });
        expect(
            (await call("POST", `/api/patient/tokens/${kabir.id}/cancel`, rahul, {})).status,
        ).toBe(409);

        const other = await patientLogin("9811111111");
        expect(
            (
                await call(
                    "POST",
                    `/api/patient/tokens/${mine.json.data.tokens[0].id}/cancel`,
                    other,
                    {},
                )
            ).status,
        ).toBe(404);
    });
});

describe("the booking window", () => {
    it("same-day only by default: tomorrow and yesterday are refused", async () => {
        const tomorrow = await bookOnline(rahul, {
            date: addDays(today(), 1),
            patient: { name: "Rahul Sharma" },
        });
        expect(tomorrow.status).toBe(409);
        expect(tomorrow.json.error).toMatchObject({
            code: "BOOKING_CLOSED",
            details: { reason: "TOO_FAR_AHEAD" },
        });
        const yesterday = await bookOnline(rahul, {
            date: addDays(today(), -1),
            patient: { name: "Rahul Sharma" },
        });
        expect(yesterday.json.error.details.reason).toBe("PAST_DATE");
    });

    it("a time with no session is refused", async () => {
        const r = await bookOnline(rahul, { start: "10:00", patient: { name: "Rahul Sharma" } });
        expect(r.json.error).toMatchObject({
            code: "BOOKING_CLOSED",
            details: { reason: "NO_SUCH_SESSION" },
        });
    });

    it("advance booking: with the clinic setting on, tomorrow opens at the opening time", async () => {
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { advanceBookingDays: 1, bookingOpensMinute: 1439 },
        });
        try {
            const minute = localMinuteOfDay(new Date(), TZ);
            if (minute < 1438) {
                // tomorrow's booking opens today at 23:59: online must wait, the desk may book now
                const online = await bookOnline(rahul, {
                    date: addDays(today(), 1),
                    patient: { name: "Rahul Sharma" },
                });
                expect(online.json.error).toMatchObject({
                    code: "BOOKING_CLOSED",
                    details: { reason: "NOT_OPEN_YET" },
                });
                const desk = await bookAtDesk(fx.skin.id, riya, {
                    doctorId: fx.mehtaDoctor.id,
                    date: addDays(today(), 1),
                    source: "RECEPTION",
                    patient: { name: "Early Caller", phone: "9822000001" },
                });
                expect(desk.status).toBe(201);
            }
        } finally {
            await prisma.clinic.update({
                where: { id: fx.skin.id },
                data: { advanceBookingDays: 0, bookingOpensMinute: 0 },
            });
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("caps", () => {
    it("a full session says so; a cancellation frees a place; numbers are never reused", async () => {
        const a = await bookAtDesk(fx.dental.id, owner, {
            doctorId: dentalDoctorId,
            patient: { name: "Dental One", phone: "9700000101" },
        });
        const b = await bookAtDesk(fx.dental.id, owner, {
            doctorId: dentalDoctorId,
            patient: { name: "Dental Two", phone: "9700000102" },
        });
        expect([a.json.data.token.tokenNumber, b.json.data.token.tokenNumber]).toEqual([1, 2]);

        const full = await bookAtDesk(fx.dental.id, owner, {
            doctorId: dentalDoctorId,
            patient: { name: "Dental Three", phone: "9700000103" },
        });
        expect(full.status).toBe(409);
        expect(full.json.error).toMatchObject({ code: "SESSION_FULL", details: { maxTokens: 2 } });

        await call(
            "POST",
            `/api/clinics/${fx.dental.id}/tokens/${a.json.data.token.id}/cancel`,
            owner,
            { reason: "Patient left" },
        );
        const after = await bookAtDesk(fx.dental.id, owner, {
            doctorId: dentalDoctorId,
            patient: { name: "Dental Three", phone: "9700000103" },
        });
        expect(after.json.data.token.tokenNumber).toBe(3);
    });

    it("10 bookings at the same instant into a 5-token session: exactly 5 succeed, numbers unique", async () => {
        const doc = await prisma.doctor.create({
            data: {
                clinicId: fx.dental.id,
                userId: fx.mehta.id,
                displayName: "Dr. Rush",
                specialty: "Dentistry",
            },
        });
        await prisma.doctorSchedule.createMany({
            data: ALL_DAY.map((weekday) => ({
                clinicId: fx.dental.id,
                doctorId: doc.id,
                weekday,
                startMinute: 0,
                endMinute: 1440,
                maxTokens: 5,
            })),
        });
        const results = await Promise.all(
            Array.from({ length: 10 }, (_, i) =>
                bookAtDesk(fx.dental.id, owner, {
                    doctorId: doc.id,
                    patient: { name: `Rush Patient ${i}`, phone: `981000000${i}` },
                }),
            ),
        );
        const okNumbers = results
            .filter((r) => r.status === 201)
            .map((r) => r.json.data.token.tokenNumber)
            .sort((x, y) => x - y);
        expect(okNumbers).toEqual([1, 2, 3, 4, 5]);
        expect(
            results
                .filter((r) => r.status === 409)
                .every((r) => r.json.error.code === "SESSION_FULL"),
        ).toBe(true);
    });

    it("the plan's daily limit per clinic (e.g. Starter: 100 tokens a day)", async () => {
        // the limit counts TODAY's tokens only (an advance booking for tomorrow doesn't use today's quota)
        const used = await prisma.token.count({
            where: {
                clinicId: fx.skin.id,
                status: { not: "CANCELLED" },
                session: { date: toDbDate(today()) },
            },
        });
        await prisma.plan.update({
            where: { code: "clinic-2" },
            data: { maxTokensPerDayPerClinic: used },
        });
        try {
            const r = await bookAtDesk(fx.skin.id, riya, {
                doctorId: fx.mehtaDoctor.id,
                patient: { name: "Over Limit", phone: "9700000104" },
            });
            expect(r.status).toBe(403);
            expect(r.json.error).toMatchObject({
                code: "PLAN_LIMIT_REACHED",
                details: { limit: "maxTokensPerDayPerClinic", max: used },
            });
            const page = await http.request("/api/public/clinics/mehta-skin-clinic/availability");
            expect(page.json.data.doctors[0].sessions[0].status).toBe("FULL");
        } finally {
            await prisma.plan.update({
                where: { code: "clinic-2" },
                data: { maxTokensPerDayPerClinic: null },
            });
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the reception desk", () => {
    let paidTokenId = "";
    let unpaidTokenId = "";

    it("a walk-in with a phone, paying cash: arrived and paid at once", async () => {
        const r = await bookAtDesk(fx.skin.id, riya, {
            doctorId: fx.mehtaDoctor.id,
            patient: { name: "Suresh Patil", phone: "98220 00002", fileNumber: "SK-101" },
            payment: { method: "CASH" },
        });
        expect(r.status).toBe(201);
        expect(r.json.data.token).toMatchObject({
            status: "ARRIVED",
            source: "WALK_IN",
            patient: { name: "Suresh Patil", phone: "+919822000002", fileNumber: "SK-101" },
            payment: { status: "PAID", paidPaise: 50000, duePaise: 0 },
        });
        expect(r.json.data.token.arrivedAt).not.toBeNull();
        paidTokenId = r.json.data.token.id;
    });

    it("a walk-in must give a mobile number", async () => {
        const none = await bookAtDesk(fx.skin.id, riya, {
            doctorId: fx.mehtaDoctor.id,
            patient: { name: "Lakshmi Bai" },
        });
        expect(none.status).toBe(422);
        expect(none.json.error.details).toHaveProperty("body.patient");

        const r = await bookAtDesk(fx.skin.id, riya, {
            doctorId: fx.mehtaDoctor.id,
            patient: { name: "Lakshmi Bai", phone: "9700000109" },
        });
        expect(r.json.data.token).toMatchObject({
            patient: { name: "Lakshmi Bai", phone: "+919700000109" },
            payment: { status: "UNPAID" },
        });
        unpaidTokenId = r.json.data.token.id;
    });

    it("the same name on the same phone is recognised as the same patient", async () => {
        const r = await bookAtDesk(fx.skin.id, riya, {
            doctorId: fx.mehtaDoctor.id,
            patient: { name: "suresh patil", phone: "9822000002" },
        });
        expect(r.status).toBe(409); // already has a token in this session
    });

    it("an URGENT patient goes to the front of the waiting line", async () => {
        const r = await bookAtDesk(fx.skin.id, riya, {
            doctorId: fx.mehtaDoctor.id,
            priority: "URGENT",
            patient: { name: "Emergency Case", phone: "9700000105" },
        });
        const list = await call(
            "GET",
            `/api/clinics/${fx.skin.id}/tokens?doctorId=${fx.mehtaDoctor.id}`,
            riya,
        );
        const waiting = list.json.data.tokens.filter((t: { status: string }) =>
            ["BOOKED", "ARRIVED"].includes(t.status),
        );
        expect(waiting[0].id).toBe(r.json.data.token.id);
        expect(waiting[0].priority).toBe("URGENT");
    });

    it("records a payment later; refuses paying twice or too much", async () => {
        const over = await call(
            "POST",
            `/api/clinics/${fx.skin.id}/tokens/${unpaidTokenId}/payments`,
            riya,
            { method: "UPI", amountPaise: 60000 },
        );
        expect(over.status).toBe(422);
        const pay = await call(
            "POST",
            `/api/clinics/${fx.skin.id}/tokens/${unpaidTokenId}/payments`,
            riya,
            { method: "UPI" },
        );
        expect(pay.status).toBe(201);
        expect(pay.json.data.token.payment).toEqual({
            status: "PAID",
            paidPaise: 50000,
            duePaise: 0,
        });
        const twice = await call(
            "POST",
            `/api/clinics/${fx.skin.id}/tokens/${unpaidTokenId}/payments`,
            riya,
            { method: "CASH" },
        );
        expect(twice.status).toBe(409);
    });

    it("cancelling a paid token reports the refund due", async () => {
        const r = await call(
            "POST",
            `/api/clinics/${fx.skin.id}/tokens/${paidTokenId}/cancel`,
            riya,
            { reason: "Doctor unavailable" },
        );
        expect(r.json.data).toMatchObject({ token: { status: "CANCELLED" }, refundDue: 50000 });
    });

    it("doctors see the list but can't book; other clinics' staff can't see it", async () => {
        const shah = await staffLogin("dr.shah@clinic.test");
        expect((await call("GET", `/api/clinics/${fx.dental.id}/tokens`, shah)).status).toBe(200);
        expect(
            (
                await bookAtDesk(fx.dental.id, shah, {
                    doctorId: dentalDoctorId,
                    patient: { name: "X Y", phone: "9700000106" },
                })
            ).status,
        ).toBe(403);
        expect((await call("GET", `/api/clinics/${fx.dental.id}/tokens`, riya)).status).toBe(404);
    });

    it("the day board counts tokens per session", async () => {
        const r = await call("GET", `/api/clinics/${fx.skin.id}/sessions`, riya);
        const s = r.json.data.doctors[0].sessions[0];
        expect(s).toMatchObject({
            start: "00:00",
            end: "24:00",
            phase: "RUNNING",
            maxTokens: null,
        });
        const live = await prisma.token.count({
            where: { sessionId: s.sessionId, status: { not: "CANCELLED" } },
        });
        expect(s.tokensBooked).toBe(live);
    });

    it("finds repeat patients by name or phone digits", async () => {
        const byPhone = await call(
            "GET",
            `/api/clinics/${fx.skin.id}/patients?search=22000002`,
            riya,
        );
        expect(byPhone.json.data.patients.map((p: { name: string }) => p.name)).toEqual([
            "Suresh Patil",
        ]);
        const byName = await call("GET", `/api/clinics/${fx.skin.id}/patients?search=sharma`, riya);
        expect(byName.json.data.patients.map((p: { name: string }) => p.name).sort()).toEqual([
            "Anaya Sharma",
            "Kabir Sharma",
            "Rahul Sharma",
        ]);
        const one = await call(
            "GET",
            `/api/clinics/${fx.skin.id}/patients/${byPhone.json.data.patients[0].id}`,
            riya,
        );
        expect(one.json.data.visits).toHaveLength(1);
    });

    it("a desk booking with a phone shows up when that patient later logs in", async () => {
        const suresh = await patientLogin("9822000002");
        const mine = await call("GET", "/api/patient/tokens?scope=all", suresh);
        expect(
            mine.json.data.tokens.map((t: { patient: { name: string } }) => t.patient.name),
        ).toContain("Suresh Patil");
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("advance booking: owner's setting, capped by the plan", () => {
    it("patients can book only as far ahead as both the owner and the plan allow", async () => {
        await prisma.clinic.update({ where: { id: fx.skin.id }, data: { advanceBookingDays: 3 } });
        await prisma.plan.update({
            where: { code: "clinic-2" },
            data: { maxAdvanceBookingDays: 1 },
        });
        try {
            const page = await http.request("/api/public/clinics/mehta-skin-clinic");
            expect(page.json.data.booking).toMatchObject({ advanceBookingDays: 1 });
            expect(page.json.data.booking.dates).toEqual([today(), addDays(today(), 1)]);

            const twoAhead = await bookAtDesk(fx.skin.id, riya, {
                doctorId: fx.mehtaDoctor.id,
                date: addDays(today(), 2),
                source: "RECEPTION",
                patient: { name: "Too Early", phone: "9700000107" },
            });
            expect(twoAhead.json.error).toMatchObject({
                code: "BOOKING_CLOSED",
                details: { reason: "TOO_FAR_AHEAD" },
            });
            const oneAhead = await bookAtDesk(fx.skin.id, riya, {
                doctorId: fx.mehtaDoctor.id,
                date: addDays(today(), 1),
                source: "RECEPTION",
                patient: { name: "Tomorrow Patient", phone: "9700000108" },
            });
            expect(oneAhead.status).toBe(201);
        } finally {
            await prisma.clinic.update({
                where: { id: fx.skin.id },
                data: { advanceBookingDays: 0 },
            });
            await prisma.plan.update({
                where: { code: "clinic-2" },
                data: { maxAdvanceBookingDays: null },
            });
        }
    });
});

describe("check-in: an online patient arrives and pays at the desk", () => {
    it("BOOKED → ARRIVED and PAID in one step; can't check in twice", async () => {
        const meera = await patientLogin("9833300001");
        const booked = await bookOnline(meera, { patient: { name: "Meera Joshi" } });
        expect(booked.json.data.token).toMatchObject({
            status: "BOOKED",
            payment: { status: "UNPAID" },
        });
        const id = booked.json.data.token.id;

        const r = await call("POST", `/api/clinics/${fx.skin.id}/tokens/${id}/check-in`, riya, {
            payment: { method: "CASH" },
        });
        expect(r.status).toBe(200);
        expect(r.json.data.token).toMatchObject({
            status: "ARRIVED",
            payment: { status: "PAID", duePaise: 0 },
        });
        expect(r.json.data.token.arrivedAt).not.toBeNull();

        expect(
            (await call("POST", `/api/clinics/${fx.skin.id}/tokens/${id}/check-in`, riya, {}))
                .status,
        ).toBe(409);
        const events = await prisma.queueEvent.findMany({
            where: { tokenId: id },
            select: { type: true },
        });
        expect(events.map((e) => e.type)).toEqual(["TOKEN_BOOKED", "TOKEN_ARRIVED"]);
    });

    it("checking in without paying leaves the fee due (the receptionist can take it later)", async () => {
        const kiran = await patientLogin("9833300002");
        const booked = await bookOnline(kiran, { patient: { name: "Kiran Rao" } });
        const r = await call(
            "POST",
            `/api/clinics/${fx.skin.id}/tokens/${booked.json.data.token.id}/check-in`,
            riya,
            {},
        );
        expect(r.json.data.token).toMatchObject({
            status: "ARRIVED",
            payment: { status: "UNPAID", duePaise: 50000 },
        });
    });
});

describe("dashboard history window (set by the owner)", () => {
    it("only the organization owner can change it", async () => {
        const meeraAdmin = await prisma.user.create({
            data: {
                name: "Clinic Admin",
                email: "cadmin@clinic.test",
                passwordHash: (await prisma.user.findUniqueOrThrow({ where: { id: fx.riya.id } }))
                    .passwordHash,
            },
        });
        await prisma.membership.create({
            data: { userId: meeraAdmin.id, clinicId: fx.skin.id, role: "ADMIN" },
        });
        const clinicAdmin = await staffLogin("cadmin@clinic.test");
        const denied = await call("PATCH", `/api/clinics/${fx.skin.id}`, clinicAdmin, {
            dashboardHistoryDays: 365,
        });
        expect(denied.status).toBe(403);
        const ok = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            dashboardHistoryDays: 7,
        });
        expect(ok.json.data.clinic.dashboardHistoryDays).toBe(7);
    });

    it("token lists and the day board only go back that far; tokens are kept", async () => {
        const old = addDays(today(), -10);
        const blocked = await call("GET", `/api/clinics/${fx.skin.id}/tokens?date=${old}`, riya);
        expect(blocked.status).toBe(403);
        expect(blocked.json.error.details).toEqual({
            historyDays: 7,
            earliestDate: addDays(today(), -6),
        });
        expect(
            (await call("GET", `/api/clinics/${fx.skin.id}/sessions?date=${old}`, owner)).status,
        ).toBe(403); // owner too
        expect(
            (
                await call(
                    "GET",
                    `/api/clinics/${fx.skin.id}/tokens?date=${addDays(today(), -6)}`,
                    riya,
                )
            ).status,
        ).toBe(200);
        expect(
            (
                await call(
                    "GET",
                    `/api/clinics/${fx.skin.id}/tokens?date=${addDays(today(), 1)}`,
                    riya,
                )
            ).status,
        ).toBe(200); // future is fine
        await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, { dashboardHistoryDays: 30 });
    });
});

describe("tokens per mobile number per day (owner's limit)", () => {
    it("one phone can't hold more than the owner allows, across family members and the desk", async () => {
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { maxTokensPerPhonePerDay: 2 },
        });
        try {
            const phone = await patientLogin("9844400001");
            expect((await bookOnline(phone, { patient: { name: "Family One" } })).status).toBe(201);
            const desk = await bookAtDesk(fx.skin.id, riya, {
                doctorId: fx.mehtaDoctor.id,
                patient: { name: "Family Two", phone: "98444 00001" },
            });
            expect(desk.status).toBe(201);

            const third = await bookOnline(phone, { patient: { name: "Family Three" } });
            expect(third.status).toBe(409);
            expect(third.json.error).toMatchObject({
                details: { reason: "PHONE_DAILY_LIMIT", max: 2, used: 2 },
            });
            expect(third.json.error.message).toMatch(/allows 2 per mobile number per day/);

            // cancelling frees a place
            const mine = await call("GET", "/api/patient/tokens", phone);
            await call(
                "POST",
                `/api/patient/tokens/${mine.json.data.tokens[0].id}/cancel`,
                phone,
                {},
            );
            expect((await bookOnline(phone, { patient: { name: "Family Three" } })).status).toBe(
                201,
            );
        } finally {
            await prisma.clinic.update({
                where: { id: fx.skin.id },
                data: { maxTokensPerPhonePerDay: null },
            });
        }
    });

    it("only the organization owner can change the limit and the tracking-link switch", async () => {
        const denied = await call("PATCH", `/api/clinics/${fx.skin.id}`, riya, {
            maxTokensPerPhonePerDay: 10,
        });
        expect(denied.status).toBe(403);
        const ok = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            maxTokensPerPhonePerDay: 5,
            publicTrackingEnabled: false,
        });
        expect(ok.json.data.clinic).toMatchObject({
            maxTokensPerPhonePerDay: 5,
            publicTrackingEnabled: false,
        });
        await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            maxTokensPerPhonePerDay: null,
            publicTrackingEnabled: true,
        });
    });
});
