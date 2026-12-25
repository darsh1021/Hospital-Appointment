import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import { localDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/** "I am also the doctor", age at the desk, the online cancellation cutoff, the QR poster. */

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>;
let riya: Record<string, string>;
const today = () => localDate(new Date(), "Asia/Kolkata");

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({
                sms: { send: async () => {} },
                patientLoginMode: "PHONE_ONLY",
            }),
        }),
    );
    await prisma.doctorSchedule.createMany({
        data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            clinicId: fx.skin.id,
            doctorId: fx.mehtaDoctor.id,
            weekday,
            startMinute: 0,
            endMinute: 1440,
        })),
    });
    owner = await login("dr.mehta@clinic.test");
    riya = await login("riya@clinic.test");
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
    const r = await http.request("/api/auth/patient/phone-login", {
        method: "POST",
        json: { phone },
    });
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const desk = (patient: Record<string, unknown>) =>
    http.request(`/api/clinics/${fx.skin.id}/tokens`, {
        method: "POST",
        headers: riya,
        json: { doctorId: fx.mehtaDoctor.id, start: "00:00", patient },
    });
const setClinic = (json: Record<string, unknown>) =>
    http.request(`/api/clinics/${fx.skin.id}`, { method: "PATCH", headers: owner, json });

// ─────────────────────────────────────────────────────────────────────────────
describe('"I am also the doctor" at sign-up', () => {
    const signup = (email: string, extra: Record<string, unknown> = {}) =>
        http.request("/api/auth/staff/signup", {
            method: "POST",
            json: {
                name: "Kavita Rao",
                email,
                password: "Kavita@2026",
                organizationName: "Rao Skin Care",
                clinic: { name: `Rao Skin ${email.slice(0, 4)}` },
                ...extra,
            },
        });

    it("creates the owner's doctor profile in the same step", async () => {
        const r = await signup("kavita@rao.test", {
            doctor: { specialty: "Dermatology", qualification: "MBBS, MD", feePaise: 60000 },
        });
        expect(r.status).toBe(201);
        expect(r.json.data.doctor).toMatchObject({
            displayName: "Dr. Kavita Rao",
            specialty: "Dermatology",
            feePaise: 60000,
        });
        expect(r.json.data.clinics[0]).toMatchObject({
            orgRole: "OWNER",
            doctorId: r.json.data.doctor.id,
        });
        expect(r.json.data.clinics[0].roles.sort()).toEqual(["ADMIN", "DOCTOR"]);

        // straight to "my day" and to setting their timings
        const auth = { authorization: `Bearer ${r.json.data.accessToken}` };
        const clinicId = r.json.data.clinic.id;
        expect(
            (await http.request(`/api/clinics/${clinicId}/reports/my-day`, { headers: auth }))
                .status,
        ).toBe(200);
        const week = await http.request(
            `/api/clinics/${clinicId}/doctors/${r.json.data.doctor.id}/schedule`,
            {
                method: "PUT",
                headers: auth,
                json: { shifts: [{ weekday: 1, start: "10:00", end: "13:00" }] },
            },
        );
        expect(week.status).toBe(200);
    });

    it("without it, no doctor profile (as before); a plan without doctors refuses it", async () => {
        const plain = await signup("plain@rao.test");
        expect(plain.json.data.doctor).toBeNull();

        await prisma.plan.update({ where: { code: "clinic-2" }, data: { maxDoctors: 0 } });
        const r = await signup("nodoc@rao.test", {
            doctor: { specialty: "Skin" },
            planCode: "clinic-2",
        });
        expect(r.status).toBe(422);
        expect(r.json.error.details).toHaveProperty("doctor");
        await prisma.plan.update({ where: { code: "clinic-2" }, data: { maxDoctors: 10 } });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("age at the desk; the clinic decides if gender / age are required", () => {
    it("the desk can give an age instead of a date of birth", async () => {
        const r = await desk({ name: "Ramesh Kulkarni", phone: "9811000001", age: 45 });
        expect(r.status).toBe(201);
        const p = await prisma.patient.findUniqueOrThrow({
            where: { id: r.json.data.token.patient.id },
        });
        expect(p.birthYear).toBe(new Date().getUTCFullYear() - 45);
        expect(p.dob).toBeNull();
        const view = await http.request(`/api/clinics/${fx.skin.id}/patients/${p.id}`, {
            headers: riya,
        });
        expect(view.json.data.patient.age).toBe(45);
    });

    it("when the clinic requires them, booking asks for gender and age", async () => {
        await setClinic({ requirePatientGender: true, requirePatientAge: true });
        const missing = await desk({ name: "Sunita Joshi", phone: "9811000002" });
        expect(missing.status).toBe(422);
        expect(missing.json.error.details).toEqual({
            "patient.gender": "Select the patient's gender",
            "patient.age": "Enter the patient's age",
        });
        const ok = await desk({
            name: "Sunita Joshi",
            phone: "9811000002",
            gender: "FEMALE",
            age: 62,
        });
        expect(ok.status).toBe(201);

        // online too
        const phone = await patientLogin("9811000003");
        const online = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
            method: "POST",
            headers: phone,
            json: {
                doctorId: fx.mehtaDoctor.id,
                date: today(),
                start: "00:00",
                patient: { name: "Online Person" },
            },
        });
        expect(online.status).toBe(422);
        expect(Object.keys(online.json.error.details).sort()).toEqual([
            "patient.age",
            "patient.gender",
        ]);
    });

    it("a returning patient without an age is asked once, and can add it with their id", async () => {
        const account = await prisma.patientAccount.create({ data: { phone: "+919811000004" } });
        const old = await prisma.patient.create({
            data: { clinicId: fx.skin.id, name: "Old Record", accountId: account.id },
        });
        const refused = await desk({ patientId: old.id });
        expect(Object.keys(refused.json.error.details).sort()).toEqual([
            "patient.age",
            "patient.gender",
        ]);
        const r = await desk({ patientId: old.id, gender: "MALE", age: 70 });
        expect(r.status).toBe(201);
        const p = await prisma.patient.findUniqueOrThrow({ where: { id: old.id } });
        expect(p).toMatchObject({ gender: "MALE", birthYear: new Date().getUTCFullYear() - 70 });
        await setClinic({ requirePatientGender: false, requirePatientAge: false });
    });

    it("a clinic admin may change these; an unrealistic age is refused", async () => {
        expect((await desk({ name: "Too Old", phone: "9811000005", age: 150 })).status).toBe(422);
        const clinicView = await http.request(`/api/clinics/${fx.skin.id}`, { headers: owner });
        expect(clinicView.json.data.clinic).toMatchObject({
            requirePatientGender: false,
            requirePatientAge: false,
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("online cancellation cutoff (owner's setting)", () => {
    it("inside the cutoff the patient can't cancel online; the desk still can", async () => {
        const phone = await patientLogin("9811000010");
        const booked = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
            method: "POST",
            headers: phone,
            json: {
                doctorId: fx.mehtaDoctor.id,
                date: today(),
                start: "00:00",
                patient: { name: "Late Canceller" },
            },
        });
        const id = booked.json.data.token.id;

        const set = await setClinic({ cancellationCutoffMinutes: 30 });
        expect(set.json.data.clinic.cancellationCutoffMinutes).toBe(30);
        // the all-day session started at 00:00, so online cancellation has closed
        const r = await http.request(`/api/patient/tokens/${id}/cancel`, {
            method: "POST",
            headers: phone,
            json: {},
        });
        expect(r.status).toBe(409);
        expect(r.json.error).toMatchObject({ details: { reason: "CANCELLATION_CUTOFF" } });
        expect(r.json.error.message).toMatch(/closes 30 minutes before the session starts/);

        const deskCancel = await http.request(`/api/clinics/${fx.skin.id}/tokens/${id}/cancel`, {
            method: "POST",
            headers: riya,
            json: { reason: "Called the clinic" },
        });
        expect(deskCancel.status).toBe(200);
    });

    it("no cutoff (null): patients cancel online any time before being called", async () => {
        await setClinic({ cancellationCutoffMinutes: null });
        const phone = await patientLogin("9811000011");
        const booked = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
            method: "POST",
            headers: phone,
            json: {
                doctorId: fx.mehtaDoctor.id,
                date: today(),
                start: "00:00",
                patient: { name: "Free Canceller" },
            },
        });
        const r = await http.request(`/api/patient/tokens/${booked.json.data.token.id}/cancel`, {
            method: "POST",
            headers: phone,
            json: {},
        });
        expect(r.status).toBe(200);
    });

    it("only the organization owner sets it", async () => {
        const r = await http.request(`/api/clinics/${fx.skin.id}`, {
            method: "PATCH",
            headers: riya,
            json: { cancellationCutoffMinutes: 10 },
        });
        expect(r.status).toBe(403);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("QR code and printable poster", () => {
    it("the clinic carries its full booking link", async () => {
        const r = await http.request(`/api/clinics/${fx.skin.id}`, { headers: riya });
        expect(r.json.data.clinic.bookingUrl).toBe("http://localhost:5173/c/mehta-skin-clinic");
    });

    it("QR code as SVG (downloadable)", async () => {
        const r = await http.request(`/api/clinics/${fx.skin.id}/qr.svg?download=1`, {
            headers: riya,
        });
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toMatch(/image\/svg\+xml/);
        expect(r.headers.get("content-disposition")).toBe(
            'attachment; filename="mehta-skin-clinic-booking-qr.svg"',
        );
        expect(r.text).toMatch(/^<svg/);
    });

    it("A4 poster: clinic, QR, English + Hindi call to action, doctors' timings; names are escaped", async () => {
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { name: "Mehta <Skin> & Hair", city: "Pune" },
        });
        const r = await http.request(`/api/clinics/${fx.skin.id}/poster`, { headers: owner });
        expect(r.status).toBe(200);
        expect(r.headers.get("content-type")).toMatch(/text\/html/);
        expect(r.text).toContain("Mehta &lt;Skin&gt; &amp; Hair");
        expect(r.text).not.toContain("<Skin>");
        expect(r.text).toContain("Scan to book your token");
        expect(r.text).toContain("टोकन बुक करने के लिए स्कैन करें");
        expect(r.text).toContain("http://localhost:5173/c/mehta-skin-clinic");
        expect(r.text).toContain("Dr. Priya Mehta");
        expect(r.text).toContain("Sun–Sat 00:00–24:00");
        expect(r.text).toContain("<svg");
    });

    it("staff of other clinics can't get it", async () => {
        const shah = await login("dr.shah@clinic.test");
        expect(
            (await http.request(`/api/clinics/${fx.skin.id}/poster`, { headers: shah })).status,
        ).toBe(404);
    });
});
