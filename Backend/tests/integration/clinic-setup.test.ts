import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import { addDays, localDate, toDbDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>; // Dr. Mehta: organization OWNER (= admin of both clinics)
let riya: Record<string, string>; // receptionist at the skin clinic

const today = () => localDate(new Date(), "Asia/Kolkata");

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({ apiRouter: createApiRouter({ sms: { send: async () => {} } }) }),
    );
    owner = await loginAs("dr.mehta@clinic.test");
    riya = await loginAs("riya@clinic.test");
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const loginAs = async (identifier: string) => {
    const r = await http.request("/api/auth/staff/login", {
        method: "POST",
        json: { identifier, password: PASSWORD },
    });
    if (r.status !== 200) throw new Error(`login ${identifier}: ${r.status}`);
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const call = (method: string, path: string, headers: Record<string, string>, json?: unknown) =>
    http.request(path, { method, headers, json });

// ─────────────────────────────────────────────────────────────────────────────
describe("clinic details and settings", () => {
    it("any staff can read the clinic, with what they may do there", async () => {
        const r = await call("GET", `/api/clinics/${fx.skin.id}`, riya);
        expect(r.status).toBe(200);
        expect(r.json.data.clinic).toMatchObject({
            name: "Mehta Skin Clinic",
            publicPath: "/c/mehta-skin-clinic",
            bookingOpensAt: "00:00",
            timezone: "Asia/Kolkata",
        });
        expect(r.json.data.you).toMatchObject({ roles: ["RECEPTIONIST"], orgRole: null });
    });

    it("the admin edits booking rules and contact details", async () => {
        const r = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            bookingOpensAt: "06:30",
            advanceBookingDays: 1,
            defaultMaxTokensPerSession: 300,
            phone: "98111 22222",
            pinCode: "411001",
            city: "Pune",
        });
        expect(r.status).toBe(200);
        expect(r.json.data.clinic).toMatchObject({
            bookingOpensAt: "06:30",
            advanceBookingDays: 1,
            defaultMaxTokensPerSession: 300,
            phone: "+919811122222",
            pinCode: "411001",
        });
        const row = await prisma.clinic.findUniqueOrThrow({ where: { id: fx.skin.id } });
        expect(row.bookingOpensMinute).toBe(390);
        expect(
            await prisma.auditLog.count({
                where: { action: "clinic.update", clinicId: fx.skin.id },
            }),
        ).toBe(1);
    });

    it("a receptionist can't change settings", async () => {
        expect(
            (await call("PATCH", `/api/clinics/${fx.skin.id}`, riya, { city: "Mumbai" })).status,
        ).toBe(403);
    });

    it("rejects bad values with field messages", async () => {
        const tz = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            timezone: "Mars/Base",
        });
        expect(tz.status).toBe(422);
        expect(tz.json.error.details).toHaveProperty("body.timezone");
        const time = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            bookingOpensAt: "25:00",
        });
        expect(time.json.error.details).toHaveProperty("body.bookingOpensAt");
        const pin = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, { pinCode: "41100" });
        expect(pin.json.error.details).toHaveProperty("body.pinCode");
    });

    it("the public page address (slug) must be free and not reserved", async () => {
        const taken = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            slug: "mehta-dental-clinic",
        });
        expect(taken.status).toBe(409);
        const reserved = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            slug: "admin",
        });
        expect(reserved.status).toBe(422);
        const ok = await call("PATCH", `/api/clinics/${fx.skin.id}`, owner, {
            slug: "mehta-skin-pune",
        });
        expect(ok.json.data.clinic.publicPath).toBe("/c/mehta-skin-pune");
    });
});

describe("public page text", () => {
    const patch = (page: unknown, who = owner) =>
        call("PATCH", `/api/clinics/${fx.skin.id}`, who, { page });

    it("starts empty in a fixed shape", async () => {
        const r = await call("GET", `/api/clinics/${fx.skin.id}`, riya);
        expect(r.json.data.clinic.page).toEqual({
            tagline: null,
            about: null,
            brandColor: null,
            facilities: [],
            languages: [],
            mapUrl: null,
            social: {
                website: null,
                instagram: null,
                facebook: null,
                youtube: null,
                x: null,
                linkedin: null,
                whatsapp: null,
            },
            whatsappUrl: null,
        });
    });

    it("the admin fills it in and patients see it on the public page", async () => {
        const r = await patch({
            tagline: "Skin, hair and nail care since 2010",
            about: "Two dermatologists.\nWalk-ins welcome.",
            brandColor: "#0e7c86",
            facilities: ["Parking", "AC waiting room", "Parking"],
            languages: ["English", "Hindi", "Marathi"],
            mapUrl: "https://maps.app.goo.gl/abc123",
            social: {
                instagram: "https://www.instagram.com/mehtaskin",
                whatsapp: "98111 22222",
            },
        });
        expect(r.status).toBe(200);
        expect(r.json.data.clinic.page).toMatchObject({
            brandColor: "#0E7C86",
            facilities: ["Parking", "AC waiting room"],
            social: { instagram: "https://www.instagram.com/mehtaskin", whatsapp: "+919811122222" },
            whatsappUrl: "https://wa.me/919811122222",
        });

        const pub = await http.request(`/api/public/clinics/${r.json.data.clinic.slug}`);
        expect(pub.status).toBe(200);
        expect(pub.json.data.clinic.page).toMatchObject({
            tagline: "Skin, hair and nail care since 2010",
            about: "Two dermatologists.\nWalk-ins welcome.",
            languages: ["English", "Hindi", "Marathi"],
            mapUrl: "https://maps.app.goo.gl/abc123",
        });
    });

    it("changes only what is sent; null or [] clears", async () => {
        await patch({
            tagline: "Old",
            facilities: ["Parking"],
            social: { youtube: "https://youtu.be/x" },
        });
        const r = await patch({
            tagline: null,
            facilities: [],
            social: { facebook: "https://facebook.com/m" },
        });
        expect(r.json.data.clinic.page).toMatchObject({
            tagline: null,
            facilities: [],
            social: { youtube: "https://youtu.be/x", facebook: "https://facebook.com/m" },
        });
        const cleared = await patch({ social: { youtube: null, facebook: null } });
        expect(cleared.json.data.clinic.page.social.youtube).toBeNull();
        const row = await prisma.clinic.findUniqueOrThrow({ where: { id: fx.skin.id } });
        expect(row.publicProfile).toMatchObject({ social: { instagram: expect.any(String) } });
        expect((row.publicProfile as { social: object }).social).not.toHaveProperty("youtube");
    });

    it("rejects unsafe or wrong links, bad colours and unknown fields", async () => {
        const js = await patch({ social: { website: "javascript:alert(1)" } });
        expect(js.status).toBe(422);
        const wrongSite = await patch({ social: { instagram: "https://evil.com/mehta" } });
        expect(wrongSite.json.error.details).toHaveProperty(["body.page.social.instagram"]);
        const color = await patch({ brandColor: "red" });
        expect(color.json.error.details).toHaveProperty(["body.page.brandColor"]);
        expect((await patch({ logoUrl: "https://x.com/a.png" })).status).toBe(422);
        expect((await patch({ social: { whatsapp: "12345" } })).status).toBe(422);
    });

    it("a receptionist can't edit it", async () => {
        expect((await patch({ tagline: "Hi" }, riya)).status).toBe(403);
    });
});

describe("adding clinics to the organization", () => {
    const url = () => `/api/organizations/${fx.org.id}/clinics`;

    it("lists all clinics with the plan limit", async () => {
        const r = await call("GET", url(), owner);
        expect(r.status).toBe(200);
        expect(r.json.data.clinics).toHaveLength(2);
        expect(r.json.data.limits).toEqual({ maxClinics: 2, activeClinics: 2 });
    });

    it("enforces the plan's clinic limit, then allows it after an upgrade", async () => {
        const full = await call("POST", url(), owner, { name: "Mehta Hair Clinic" });
        expect(full.status).toBe(403);
        expect(full.json.error).toMatchObject({
            code: "PLAN_LIMIT_REACHED",
            details: { limit: "maxClinics", max: 2, used: 2 },
        });

        await prisma.plan.update({ where: { code: "clinic-2" }, data: { maxClinics: 3 } });
        const r = await call("POST", url(), owner, {
            name: "Mehta Hair Clinic",
            city: "Pune",
            bookingOpensAt: "07:00",
        });
        expect(r.status).toBe(201);
        expect(r.json.data.clinic).toMatchObject({
            slug: "mehta-hair-clinic",
            bookingOpensAt: "07:00",
            organizationId: fx.org.id,
        });
        // the owner can switch to it straight away
        const me = await call("GET", "/api/auth/staff/me", owner);
        expect(me.json.data.clinics.map((c: { clinicName: string }) => c.clinicName)).toContain(
            "Mehta Hair Clinic",
        );
    });

    it("clinic-only staff can't see or add organization clinics", async () => {
        expect((await call("GET", url(), riya)).status).toBe(404);
        expect((await call("POST", url(), riya, { name: "Sneaky Clinic" })).status).toBe(404);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("doctors and their OPD schedule", () => {
    const docUrl = (rest = "") => `/api/clinics/${fx.skin.id}/doctors/${fx.mehtaDoctor.id}${rest}`;
    const week = [1, 2, 3, 4, 5, 6].map((weekday) => ({
        weekday,
        start: "10:00",
        end: "13:00",
        label: "Morning OPD",
    }));

    it("reception sees the doctor list", async () => {
        const r = await call("GET", `/api/clinics/${fx.skin.id}/doctors`, riya);
        expect(r.status).toBe(200);
        expect(r.json.data.doctors).toEqual([
            expect.objectContaining({
                displayName: "Dr. Priya Mehta",
                specialty: "Dermatology",
                schedule: [],
            }),
        ]);
    });

    it("the admin sets the weekly OPD schedule, including a capped evening shift", async () => {
        const r = await call("PUT", docUrl("/schedule"), owner, {
            shifts: [
                ...week,
                {
                    weekday: 1,
                    start: "17:00",
                    end: "21:00",
                    label: "Evening OPD",
                    maxTokens: 40,
                    feePaise: 70000,
                },
            ],
        });
        expect(r.status).toBe(200);
        expect(r.json.data.schedule).toHaveLength(7);
        expect(r.json.data.schedule[0]).toMatchObject({
            day: "Monday",
            start: "10:00",
            end: "13:00",
            label: "Morning OPD",
        });
        expect(r.json.data.schedule[1]).toMatchObject({
            day: "Monday",
            start: "17:00",
            end: "21:00",
            maxTokens: 40,
            feePaise: 70000,
        });
    });

    it("replacing the week switches the old shifts off (kept for history)", async () => {
        const r = await call("PUT", docUrl("/schedule"), owner, { shifts: week });
        expect(r.json.data.schedule).toHaveLength(6);
        expect(
            await prisma.doctorSchedule.count({
                where: { doctorId: fx.mehtaDoctor.id, isActive: false },
            }),
        ).toBe(7);
    });

    it("refuses overlapping or impossible shifts, pointing at the row", async () => {
        const r = await call("PUT", docUrl("/schedule"), owner, {
            shifts: [
                { weekday: 1, start: "10:00", end: "13:00" },
                { weekday: 1, start: "12:00", end: "14:00" },
            ],
        });
        expect(r.status).toBe(422);
        expect(r.json.error.details["body.shifts.1"]).toMatch(/Overlaps Monday 10:00–13:00/);
    });

    it("only the admin can change schedules and profiles", async () => {
        expect((await call("PUT", docUrl("/schedule"), riya, { shifts: week })).status).toBe(403);
        expect((await call("PATCH", docUrl(), riya, { feePaise: 1 })).status).toBe(403);
    });

    it("the admin edits the doctor's fee, token cap and usual consultation time", async () => {
        const r = await call("PATCH", docUrl(), owner, {
            feePaise: 60000,
            maxTokensPerSession: 80,
            defaultConsultMinutes: 8,
        });
        expect(r.status).toBe(200);
        expect(r.json.data.doctor).toMatchObject({
            feePaise: 60000,
            fee: "₹600",
            maxTokensPerSession: 80,
            defaultConsultMinutes: 8,
        });
        expect(
            (await prisma.doctor.findUniqueOrThrow({ where: { id: fx.mehtaDoctor.id } }))
                .defaultServiceSec,
        ).toBe(480);
    });

    it("a doctor from another clinic is not reachable through this clinic", async () => {
        const shahDental = await prisma.doctor.create({
            data: {
                clinicId: fx.dental.id,
                userId: fx.shah.id,
                displayName: "Dr. Rohan Shah",
                specialty: "Dentistry",
            },
        });
        expect(
            (await call("GET", `/api/clinics/${fx.skin.id}/doctors/${shahDental.id}`, owner))
                .status,
        ).toBe(404);
        expect(
            (await call("GET", `/api/clinics/${fx.dental.id}/doctors/${shahDental.id}`, owner))
                .status,
        ).toBe(200);
    });
});

describe("leave days and custom hours", () => {
    const url = (rest = "") =>
        `/api/clinics/${fx.skin.id}/doctors/${fx.mehtaDoctor.id}/exceptions${rest}`;

    it("the admin marks a leave day; it shows up in the doctor's upcoming list", async () => {
        const date = addDays(today(), 3);
        const r = await call("POST", url(), owner, { date, type: "CLOSED", reason: "Conference" });
        expect(r.status).toBe(201);
        expect(r.json.data.exception).toMatchObject({
            date,
            type: "CLOSED",
            start: null,
            reason: "Conference",
        });

        const list = await call("GET", url(), riya);
        expect(list.json.data.exceptions.map((e: { date: string }) => e.date)).toContain(date);
        const doctor = await call(
            "GET",
            `/api/clinics/${fx.skin.id}/doctors/${fx.mehtaDoctor.id}`,
            riya,
        );
        expect(doctor.json.data.exceptions).toHaveLength(1);
    });

    it("one entry per day; past dates and half-filled custom hours are refused", async () => {
        const dup = await call("POST", url(), owner, { date: addDays(today(), 3), type: "CLOSED" });
        expect(dup.status).toBe(409);
        const past = await call("POST", url(), owner, {
            date: addDays(today(), -1),
            type: "CLOSED",
        });
        expect(past.json.error.details).toHaveProperty("date");
        const half = await call("POST", url(), owner, {
            date: addDays(today(), 4),
            type: "CUSTOM_HOURS",
            start: "11:00",
        });
        expect(half.status).toBe(422);
    });

    it("custom hours for one day", async () => {
        const r = await call("POST", url(), owner, {
            date: addDays(today(), 5),
            type: "CUSTOM_HOURS",
            start: "11:00",
            end: "12:30",
        });
        expect(r.status).toBe(201);
        expect(r.json.data.exception).toMatchObject({
            type: "CUSTOM_HOURS",
            start: "11:00",
            end: "12:30",
        });
    });

    it("can't close a day that already has booked tokens", async () => {
        const date = addDays(today(), 6);
        await prisma.queueSession.create({
            data: {
                clinicId: fx.skin.id,
                doctorId: fx.mehtaDoctor.id,
                date: toDbDate(date),
                startMinute: 600,
                endMinute: 780,
                nextTokenNumber: 5, // tokens 1–4 booked
            },
        });
        const r = await call("POST", url(), owner, { date, type: "CLOSED" });
        expect(r.status).toBe(409);
        expect(r.json.error.details).toEqual({ bookedTokens: 4 });
    });

    it("the admin removes a leave day; reception can't", async () => {
        const list = await call("GET", url(), owner);
        const id = list.json.data.exceptions[0].id;
        expect((await call("DELETE", url(`/${id}`), riya)).status).toBe(403);
        expect((await call("DELETE", url(`/${id}`), owner)).status).toBe(204);
        expect((await call("DELETE", url(`/${id}`), owner)).status).toBe(404);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("staff working hours (duty roster)", () => {
    const url = (userId: string) => `/api/clinics/${fx.skin.id}/staff/${userId}/working-hours`;

    it("the admin sets a receptionist's weekly duty hours", async () => {
        const r = await call("PUT", url(fx.riya.id), owner, {
            shifts: [
                { weekday: 1, start: "09:00", end: "14:00", label: "Morning desk" },
                { weekday: 1, start: "16:00", end: "20:00", label: "Evening desk" },
                { weekday: 3, start: "09:00", end: "14:00" },
            ],
        });
        expect(r.status).toBe(200);
        expect(r.json.data).toMatchObject({ name: "Riya Patil" });
        expect(r.json.data.workingHours).toEqual([
            { weekday: 1, day: "Monday", start: "09:00", end: "14:00", label: "Morning desk" },
            { weekday: 1, day: "Monday", start: "16:00", end: "20:00", label: "Evening desk" },
            { weekday: 3, day: "Wednesday", start: "09:00", end: "14:00", label: null },
        ]);
    });

    it("the staff list shows everyone's hours; the admin can set a doctor's duty hours too", async () => {
        await call("PUT", url(fx.mehta.id), owner, {
            shifts: [{ weekday: 2, start: "10:00", end: "18:00" }],
        });
        const list = await call("GET", `/api/clinics/${fx.skin.id}/staff`, owner);
        const byName = Object.fromEntries(
            list.json.data.staff.map((s: { name: string; workingHours: unknown[] }) => [
                s.name,
                s.workingHours.length,
            ]),
        );
        expect(byName).toMatchObject({ "Riya Patil": 3, "Dr. Priya Mehta": 1 });
    });

    it("replacing clears the old roster; [] clears everything", async () => {
        const r = await call("PUT", url(fx.riya.id), owner, { shifts: [] });
        expect(r.json.data.workingHours).toEqual([]);
        expect(await prisma.staffWorkingHour.count({ where: { userId: fx.riya.id } })).toBe(0);
    });

    it("refuses overlaps; the person must work at this clinic; only admins may set it", async () => {
        const bad = await call("PUT", url(fx.riya.id), owner, {
            shifts: [
                { weekday: 1, start: "09:00", end: "14:00" },
                { weekday: 1, start: "13:00", end: "15:00" },
            ],
        });
        expect(bad.status).toBe(422);
        expect((await call("PUT", url(fx.shah.id), owner, { shifts: [] })).status).toBe(404); // works at dental, not skin
        expect((await call("PUT", url(fx.riya.id), riya, { shifts: [] })).status).toBe(403);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("custom registration fields", () => {
    const url = (rest = "") => `/api/clinics/${fx.skin.id}/form-fields${rest}`;
    let bloodGroupId = "";

    it("the admin adds a dropdown; the key comes from the label", async () => {
        const r = await call("POST", url(), owner, {
            label: "Blood group",
            type: "SELECT",
            options: ["A+", "B+", "O+", " a+ "],
            required: true,
        });
        expect(r.status).toBe(201);
        expect(r.json.data.field).toMatchObject({
            key: "blood_group",
            type: "SELECT",
            required: true,
            options: ["A+", "B+", "O+"],
        });
        bloodGroupId = r.json.data.field.id;
        await call("POST", url(), owner, { label: "Address", type: "TEXTAREA" });
    });

    it("refuses duplicates, built-in keys and options that don't fit the type", async () => {
        expect(
            (await call("POST", url(), owner, { label: "Blood group", type: "TEXT" })).status,
        ).toBe(409);
        const reserved = await call("POST", url(), owner, {
            label: "Mobile",
            key: "phone",
            type: "TEXT",
        });
        expect(reserved.json.error.details.key).toMatch(/already part of every form/);
        const noOptions = await call("POST", url(), owner, {
            label: "Gender identity",
            type: "SELECT",
            options: ["One"],
        });
        expect(noOptions.json.error.details.options).toMatch(/at least 2/);
        const extraOptions = await call("POST", url(), owner, {
            label: "Notes",
            type: "TEXT",
            options: ["a", "b"],
        });
        expect(extraOptions.status).toBe(422);
    });

    it("reception reads the form (in order) but can't change it", async () => {
        const r = await call("GET", url(), riya);
        expect(r.json.data.fields.map((f: { key: string }) => f.key)).toEqual([
            "blood_group",
            "address",
        ]);
        expect(r.json.data.builtIn).toEqual(["name", "phone"]);
        expect((await call("POST", url(), riya, { label: "Hack", type: "TEXT" })).status).toBe(403);
    });

    it("the admin edits, hides and restores a field; the key never changes", async () => {
        const edit = await call("PATCH", url(`/${bloodGroupId}`), owner, {
            label: "Blood group (if known)",
            required: false,
        });
        expect(edit.json.data.field).toMatchObject({
            key: "blood_group",
            label: "Blood group (if known)",
            required: false,
        });

        expect((await call("DELETE", url(`/${bloodGroupId}`), owner)).status).toBe(204);
        const visible = await call("GET", url(), riya);
        expect(visible.json.data.fields.map((f: { key: string }) => f.key)).toEqual(["address"]);
        const all = await call("GET", url("?includeInactive=true"), owner);
        expect(all.json.data.fields).toHaveLength(2);

        const restore = await call("PATCH", url(`/${bloodGroupId}`), owner, { isActive: true });
        expect(restore.json.data.field.isActive).toBe(true);
    });
});
