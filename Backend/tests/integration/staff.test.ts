import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>; // Dr. Mehta, organization OWNER

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({ apiRouter: createApiRouter({ sms: { send: async () => {} } }) }),
    );
    owner = await loginAs("dr.mehta@clinic.test");
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const loginAs = async (identifier: string, password = PASSWORD) => {
    const r = await http.request("/api/auth/staff/login", {
        method: "POST",
        json: { identifier, password },
    });
    if (r.status !== 200) throw new Error(`login ${identifier} failed: ${r.status} ${r.text}`);
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const staffUrl = (clinicId: string, rest = "") => `/api/clinics/${clinicId}/staff${rest}`;
const addStaff = (headers: Record<string, string>, clinicId: string, json: unknown) =>
    http.request(staffUrl(clinicId), { method: "POST", headers, json });
const changePassword = (
    headers: Record<string, string>,
    currentPassword: string,
    newPassword: string,
) =>
    http.request("/api/auth/staff/password", {
        method: "POST",
        headers,
        json: { currentPassword, newPassword },
    });

// ─────────────────────────────────────────────────────────────────────────────
describe("owner sign-up", () => {
    const signup = (json: Record<string, unknown>) =>
        http.request("/api/auth/staff/signup", { method: "POST", json });
    const base = {
        name: "Dr. Kavita Rao",
        email: "kavita@newclinic.test",
        phone: "9811100001",
        password: "Kavita@2026",
        organizationName: "Rao Skin Care",
        clinic: {
            name: "Mehta Skin Clinic",
            city: "Pune",
            state: "Maharashtra",
            category: "Dermatology",
        },
    };

    it("creates the owner, organization, first clinic and a 14-day trial, and logs in", async () => {
        const r = await signup(base);
        expect(r.status).toBe(201);
        expect(r.json.data.accessToken).toMatch(/^ey/);
        expect(r.json.data.user).toMatchObject({
            name: "Dr. Kavita Rao",
            phone: "+919811100001",
            mustChangePassword: false,
        });
        // slug taken by the existing clinic → "-2"
        expect(r.json.data.clinic.slug).toBe("mehta-skin-clinic-2");
        expect(r.json.data.clinics).toEqual([
            expect.objectContaining({
                clinicName: "Mehta Skin Clinic",
                orgRole: "OWNER",
                roles: ["ADMIN"],
            }),
        ]);
        const trialDays =
            (new Date(r.json.data.subscription.trialEndsAt).getTime() - Date.now()) / 86_400_000;
        expect(r.json.data.subscription).toMatchObject({ plan: "clinic-2", status: "TRIALING" });
        expect(Math.round(trialDays)).toBe(14);

        const sub = await prisma.subscription.findFirstOrThrow({
            where: { organization: { name: "Rao Skin Care" } },
        });
        expect(sub).toMatchObject({ status: "TRIALING", pricePaise: 90000 });
    });

    it("refuses an email that already has an account", async () => {
        const r = await signup({ ...base, phone: undefined, organizationName: "Other" });
        expect(r.status).toBe(409);
        expect(r.json.error.details).toEqual({ field: "email" });
    });

    it("rejects a weak password and an unknown plan", async () => {
        const weak = await signup({
            ...base,
            email: "x1@newclinic.test",
            phone: undefined,
            password: "weak",
        });
        expect(weak.status).toBe(422);
        expect(weak.json.error.details.password).toMatch(/at least 8 characters/);

        const plan = await signup({
            ...base,
            email: "x2@newclinic.test",
            phone: undefined,
            planCode: "gold",
        });
        expect(plan.status).toBe(422);
        expect(plan.json.error.details).toHaveProperty("planCode");
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("adding staff with a temporary password", () => {
    let tempPassword = "";

    it("owner adds a receptionist; a temporary password is generated and shown once", async () => {
        const r = await addStaff(owner, fx.skin.id, {
            name: "Neha Kulkarni",
            phone: "98222 00001",
            role: "RECEPTIONIST",
        });
        expect(r.status).toBe(201);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.json.data).toMatchObject({ existingAccount: false, loginWith: "+919822200001" });
        expect(r.json.data.temporaryPassword).toMatch(/^Temp-[A-Z2-9]{4}-[2-9]{4}[A-Z2-9]{2}$/);
        expect(r.json.data.staff).toMatchObject({
            name: "Neha Kulkarni",
            roles: ["RECEPTIONIST"],
            mustChangePassword: true,
        });
        tempPassword = r.json.data.temporaryPassword;
    });

    it("first login with the temporary password: only 'set your password' is allowed", async () => {
        const login = await http.request("/api/auth/staff/login", {
            method: "POST",
            json: { identifier: "9822200001", password: tempPassword },
        });
        expect(login.status).toBe(200);
        expect(login.json.data.user.mustChangePassword).toBe(true);
        const h = { authorization: `Bearer ${login.json.data.accessToken}` };

        const blocked = await http.request(staffUrl(fx.skin.id), { headers: h });
        expect(blocked.status).toBe(403);
        expect(blocked.json.error.code).toBe("PASSWORD_CHANGE_REQUIRED");
        expect((await http.request("/api/auth/staff/me", { headers: h })).status).toBe(200);

        const changed = await changePassword(h, tempPassword, "Neha@Desk2026");
        expect(changed.status).toBe(200);
        const me = await http.request("/api/auth/staff/me", { headers: h });
        expect(me.json.data.user.mustChangePassword).toBe(false);

        // the gate is gone: now only the normal role check applies (receptionists can't manage staff)
        const after = await http.request(staffUrl(fx.skin.id), { headers: h });
        expect(after.json.error.code).toBe("FORBIDDEN");
        expect((await loginAs("9822200001", "Neha@Desk2026")).authorization).toMatch(/^Bearer/);
    });

    it("owner can set the temporary password; weak ones are refused", async () => {
        const weak = await addStaff(owner, fx.skin.id, {
            name: "Weak Pass",
            email: "weak@clinic.test",
            role: "RECEPTIONIST",
            temporaryPassword: "1234",
        });
        expect(weak.status).toBe(422);
        expect(weak.json.error.details).toHaveProperty("temporaryPassword");

        const r = await addStaff(owner, fx.skin.id, {
            name: "Sana Shaikh",
            email: "sana@clinic.test",
            role: "RECEPTIONIST",
            temporaryPassword: "Welcome@123",
        });
        expect(r.status).toBe(201);
        expect(r.json.data.temporaryPassword).toBe("Welcome@123");
    });

    it("needs an email or a mobile, and doctor details for doctors", async () => {
        const none = await addStaff(owner, fx.skin.id, {
            name: "No Contact",
            role: "RECEPTIONIST",
        });
        expect(none.status).toBe(422);
        const doc = await addStaff(owner, fx.skin.id, {
            name: "Dr. No Details",
            email: "nodetails@clinic.test",
            role: "DOCTOR",
        });
        expect(doc.status).toBe(422);
        expect(doc.json.error.details).toHaveProperty("body.doctor");
    });

    it("an existing account (a doctor from the dental clinic) keeps their login and gets access here too", async () => {
        const r = await addStaff(owner, fx.skin.id, {
            name: "ignored",
            email: "dr.shah@clinic.test",
            role: "DOCTOR",
            doctor: { specialty: "Dermatology", feePaise: 60000 },
        });
        expect(r.status).toBe(201);
        expect(r.json.data).toMatchObject({ existingAccount: true, temporaryPassword: null });
        expect(r.json.data.staff).toMatchObject({
            name: "Dr. Rohan Shah",
            roles: ["DOCTOR"],
            mustChangePassword: false,
        });
        expect(r.json.data.staff.doctor).toMatchObject({
            displayName: "Dr. Rohan Shah",
            specialty: "Dermatology",
            feePaise: 60000,
        });

        const shah = await http.request("/api/auth/staff/login", {
            method: "POST",
            json: { identifier: "dr.shah@clinic.test", password: PASSWORD },
        });
        expect(shah.json.data.clinics.map((c: { clinicName: string }) => c.clinicName)).toEqual([
            "Mehta Dental Clinic",
            "Mehta Skin Clinic",
        ]);

        const again = await addStaff(owner, fx.skin.id, {
            name: "Dr. Rohan Shah",
            email: "dr.shah@clinic.test",
            role: "DOCTOR",
            doctor: { specialty: "Dermatology" },
        });
        expect(again.status).toBe(409);
    });

    it("lists the clinic's staff plus the organization's admins", async () => {
        const r = await http.request(staffUrl(fx.skin.id), { headers: owner });
        expect(r.status).toBe(200);
        const names = r.json.data.staff.map((s: { name: string }) => s.name);
        expect(names).toEqual(
            expect.arrayContaining([
                "Riya Patil",
                "Neha Kulkarni",
                "Dr. Rohan Shah",
                "Dr. Priya Mehta",
            ]),
        );
        expect(r.json.data.organizationAdmins).toEqual([
            expect.objectContaining({ name: "Dr. Priya Mehta", orgRole: "OWNER" }),
        ]);
        for (const s of r.json.data.staff) expect(s).not.toHaveProperty("passwordHash");
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("who may manage staff", () => {
    it("a receptionist can't add staff; another clinic's receptionist can't even see the list", async () => {
        const riya = await loginAs("riya@clinic.test");
        expect(
            (
                await addStaff(riya, fx.skin.id, {
                    name: "X Y",
                    email: "xy@clinic.test",
                    role: "RECEPTIONIST",
                })
            ).status,
        ).toBe(403);
        expect((await http.request(staffUrl(fx.dental.id), { headers: riya })).status).toBe(404);
    });

    it("a clinic admin can add receptionists but not other admins", async () => {
        const add = await addStaff(owner, fx.skin.id, {
            name: "Manager Meera",
            email: "meera@clinic.test",
            role: "ADMIN",
            temporaryPassword: "Meera@Temp1",
        });
        expect(add.status).toBe(201);
        const temp = await loginAs("meera@clinic.test", "Meera@Temp1");
        await changePassword(temp, "Meera@Temp1", "Meera@Own2026");
        const meera = await loginAs("meera@clinic.test", "Meera@Own2026");

        const admin = await addStaff(meera, fx.skin.id, {
            name: "Another Admin",
            email: "aa@clinic.test",
            role: "ADMIN",
        });
        expect(admin.status).toBe(403);
        const recep = await addStaff(meera, fx.skin.id, {
            name: "Front Desk Two",
            email: "fd2@clinic.test",
            role: "RECEPTIONIST",
        });
        expect(recep.status).toBe(201);
        // and she manages only her clinic
        expect((await http.request(staffUrl(fx.dental.id), { headers: meera })).status).toBe(404);
    });

    it("enforces the plan's doctor limit", async () => {
        const doctors = await prisma.doctor.count({
            where: { isActive: true, clinic: { organizationId: fx.org.id } },
        });
        await prisma.plan.update({ where: { code: "clinic-2" }, data: { maxDoctors: doctors } });
        try {
            const r = await addStaff(owner, fx.dental.id, {
                name: "Dr. Extra",
                email: "extra@clinic.test",
                role: "DOCTOR",
                doctor: { specialty: "Dentistry" },
            });
            expect(r.status).toBe(403);
            expect(r.json.error).toMatchObject({
                code: "PLAN_LIMIT_REACHED",
                details: { limit: "maxDoctors", max: doctors, used: doctors },
            });
        } finally {
            await prisma.plan.update({ where: { code: "clinic-2" }, data: { maxDoctors: 10 } });
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("changing roles and removing access", () => {
    it("owner gives the receptionist admin rights, then removes all her access, then restores it", async () => {
        const url = staffUrl(fx.skin.id, `/${fx.riya.id}`);
        const promote = await http.request(url, {
            method: "PATCH",
            headers: owner,
            json: { roles: ["RECEPTIONIST", "ADMIN"] },
        });
        expect(promote.status).toBe(200);
        expect(promote.json.data.staff.roles.sort()).toEqual(["ADMIN", "RECEPTIONIST"]);

        const riya = await loginAs("riya@clinic.test");
        expect((await http.request(staffUrl(fx.skin.id), { headers: riya })).status).toBe(200);

        const remove = await http.request(url, {
            method: "PATCH",
            headers: owner,
            json: { isActive: false },
        });
        expect(remove.json.data.staff).toMatchObject({ roles: [], isActive: false });
        // effective on her very next request, with the same token
        expect((await http.request(staffUrl(fx.skin.id), { headers: riya })).status).toBe(404);

        const restore = await http.request(url, {
            method: "PATCH",
            headers: owner,
            json: { roles: ["RECEPTIONIST"] },
        });
        expect(restore.json.data.staff).toMatchObject({ roles: ["RECEPTIONIST"], isActive: true });
    });

    it("nobody can change their own access", async () => {
        const r = await http.request(staffUrl(fx.skin.id, `/${fx.mehta.id}`), {
            method: "PATCH",
            headers: owner,
            json: { isActive: false },
        });
        expect(r.status).toBe(403);
    });

    it("unknown staff member → 404", async () => {
        const r = await http.request(staffUrl(fx.skin.id, "/clunknownuser000000000001"), {
            method: "PATCH",
            headers: owner,
            json: { isActive: false },
        });
        expect(r.status).toBe(404);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("resetting a password", () => {
    it("gives a new temporary password, logs the person out everywhere, and forces a change", async () => {
        const riya = await loginAs("riya@clinic.test");
        const r = await http.request(staffUrl(fx.skin.id, `/${fx.riya.id}/reset-password`), {
            method: "POST",
            headers: owner,
            json: {},
        });
        expect(r.status).toBe(200);
        expect(r.json.data.temporaryPassword).toMatch(/^Temp-/);
        expect(r.json.data.endedSessions).toBeGreaterThanOrEqual(1);

        expect((await http.request("/api/auth/staff/me", { headers: riya })).status).toBe(401); // old session gone
        expect(
            (
                await http.request("/api/auth/staff/login", {
                    method: "POST",
                    json: { identifier: "riya@clinic.test", password: PASSWORD },
                })
            ).status,
        ).toBe(401); // old password gone
        const temp = await loginAs("riya@clinic.test", r.json.data.temporaryPassword);
        expect((await http.request(staffUrl(fx.skin.id), { headers: temp })).json.error.code).toBe(
            "PASSWORD_CHANGE_REQUIRED",
        );

        const audit = await prisma.auditLog.findFirst({
            where: { action: "staff.reset_password", entityId: fx.riya.id },
        });
        expect(audit).toMatchObject({ actorUserId: fx.mehta.id, clinicId: fx.skin.id });
    });

    it("refuses when the person also works for another organization", async () => {
        const other = await prisma.organization.create({ data: { name: "City Dental Group" } });
        const otherClinic = await prisma.clinic.create({
            data: { organizationId: other.id, name: "City Dental", slug: "city-dental" },
        });
        await prisma.membership.create({
            data: { userId: fx.shah.id, clinicId: otherClinic.id, role: "DOCTOR" },
        });

        const r = await http.request(staffUrl(fx.dental.id, `/${fx.shah.id}/reset-password`), {
            method: "POST",
            headers: owner,
            json: {},
        });
        expect(r.status).toBe(403);
        expect(r.json.error.message).toMatch(/another organization/);
        // Shah's password still works
        expect((await loginAs("dr.shah@clinic.test")).authorization).toMatch(/^Bearer/);
    });
});
