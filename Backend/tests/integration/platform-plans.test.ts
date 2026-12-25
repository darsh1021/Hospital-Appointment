import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import { serve } from "../helpers/server.js";
import { FEATURE_KEYS, PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let superAdmin: Record<string, string>;
let support: Record<string, string>;
let owner: Record<string, string>; // Dr. Mehta, a customer on "clinic-2"
let planId = "";

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({ apiRouter: createApiRouter({ sms: { send: async () => {} } }) }),
    );
    superAdmin = await platformLogin("superadmin@platform.test");
    support = await platformLogin("support@platform.test");
    owner = await staffLogin("dr.mehta@clinic.test");
    planId = (await prisma.plan.findUniqueOrThrow({ where: { code: "clinic-2" } })).id;
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const platformLogin = async (email: string) => {
    const r = await http.request("/api/platform/auth/login", {
        method: "POST",
        json: { email, password: PASSWORD },
    });
    if (r.status !== 200) throw new Error(`platform login ${email}: ${r.status}`);
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const staffLogin = async (identifier: string) => {
    const r = await http.request("/api/auth/staff/login", {
        method: "POST",
        json: { identifier, password: PASSWORD },
    });
    if (r.status !== 200) throw new Error(`staff login ${identifier}: ${r.status}`);
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const call = (method: string, path: string, headers: Record<string, string>, json?: unknown) =>
    http.request(path, { method, headers, json });
const patchPlan = (json: unknown) =>
    call("PATCH", `/api/platform/plans/${planId}`, superAdmin, json);
const addReceptionist = (email: string) =>
    call("POST", `/api/clinics/${fx.skin.id}/staff`, owner, {
        name: "New Desk",
        email,
        role: "RECEPTIONIST",
    });

// ─────────────────────────────────────────────────────────────────────────────
describe("who can manage plans", () => {
    it("any platform role can read the catalogue; only the super admin can change it", async () => {
        const list = await call("GET", "/api/platform/plans", support);
        expect(list.status).toBe(200);
        expect(list.json.data.plans[0]).toMatchObject({ code: "clinic-2", customers: 1 });
        expect(
            (await call("GET", "/api/platform/features", support)).json.data.features,
        ).toHaveLength(FEATURE_KEYS.length);

        expect(
            (await call("PATCH", `/api/platform/plans/${planId}`, support, { name: "Hacked" }))
                .status,
        ).toBe(403);
        expect(
            (await call("POST", "/api/platform/features", support, { key: "X_FEATURE", name: "X" }))
                .status,
        ).toBe(403);
    });

    it("clinic owners can't reach the platform admin at all", async () => {
        expect((await call("GET", "/api/platform/plans", owner)).status).toBe(401);
    });
});

describe("creating a plan", () => {
    it("the super admin creates Starter: 1 clinic, 5 staff, 100 tokens a day, chosen features, prices", async () => {
        const r = await call("POST", "/api/platform/plans", superAdmin, {
            code: "starter",
            name: "Starter",
            highlights: ["1 clinic", "Up to 5 staff", "100 tokens a day"],
            featureKeys: ["sms_alerts"],
            limits: { maxClinics: 1, maxStaff: 5, maxDoctors: 2, maxTokensPerDayPerClinic: 100 },
            isPublic: true,
            prices: [
                { interval: "MONTHLY", amountPaise: 50000 },
                { interval: "YEARLY", amountPaise: 500000 },
            ],
        });
        expect(r.status).toBe(201);
        expect(r.json.data.plan).toMatchObject({
            code: "starter",
            featureKeys: ["SMS_ALERTS"],
            limits: { maxClinics: 1, maxStaff: 5, maxDoctors: 2, maxTokensPerDayPerClinic: 100 },
            isPublic: true,
            customers: 0,
        });
        expect(r.json.data.plan.prices.map((p: { amount: string }) => p.amount).sort()).toEqual([
            "₹5,000",
            "₹500",
        ]);
    });

    it("refuses unknown features, a public plan with no monthly price, and duplicate codes", async () => {
        const unknown = await call("POST", "/api/platform/plans", superAdmin, {
            code: "x1",
            name: "X1",
            featureKeys: ["TELEPORTATION"],
        });
        expect(unknown.json.error.details.featureKeys).toMatch(/Unknown feature: TELEPORTATION/);
        const noPrice = await call("POST", "/api/platform/plans", superAdmin, {
            code: "x2",
            name: "X2",
            isPublic: true,
        });
        expect(noPrice.json.error.details).toHaveProperty("isPublic");
        const dup = await call("POST", "/api/platform/plans", superAdmin, {
            code: "starter",
            name: "Again",
        });
        expect(dup.status).toBe(409);
    });

    it("a new owner can sign up on the new plan straight away", async () => {
        const r = await http.request("/api/auth/staff/signup", {
            method: "POST",
            json: {
                name: "Dr. Small",
                email: "small@clinic.test",
                password: "Small@2026",
                organizationName: "Small Clinic",
                clinic: { name: "Small Skin Clinic" },
                planCode: "starter",
            },
        });
        expect(r.status).toBe(201);
        expect(r.json.data.subscription.plan).toBe("starter");
        const org = await call("GET", `/api/organizations/${r.json.data.organization.id}`, {
            authorization: `Bearer ${r.json.data.accessToken}`,
        });
        expect(org.json.data.entitlements).toMatchObject({
            limits: { maxStaff: 5, maxTokensPerDayPerClinic: 100 },
            features: ["SMS_ALERTS"],
            usage: { maxStaff: 1, maxClinics: 1 },
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("limits apply to customers on the very next request", () => {
    it("lowering the staff limit blocks new staff (with a clear message), existing staff stay", async () => {
        // Mehta Healthcare has 3 people: Dr. Mehta (owner), Dr. Shah, Riya
        const r = await patchPlan({ limits: { maxStaff: 3 } });
        expect(r.json.data.plan.limits.maxStaff).toBe(3);

        const blocked = await addReceptionist("desk4@clinic.test");
        expect(blocked.status).toBe(403);
        expect(blocked.json.error).toMatchObject({
            code: "PLAN_LIMIT_REACHED",
            details: { limit: "maxStaff", max: 3, used: 3 },
        });
        expect(blocked.json.error.message).toMatch(/allows 3 staff members/);

        // someone already in the organization doesn't use a new place
        const shahAtSkin = await call("POST", `/api/clinics/${fx.skin.id}/staff`, owner, {
            name: "Dr. Rohan Shah",
            email: "dr.shah@clinic.test",
            role: "RECEPTIONIST",
        });
        expect(shahAtSkin.status).toBe(201);
    });

    it("a custom deal for this one customer lifts the limit; removing the deal restores the plan", async () => {
        const deal = await call(
            "PUT",
            `/api/platform/organizations/${fx.org.id}/override`,
            superAdmin,
            {
                limits: { maxStaff: 10 },
                reason: "Launch offer for early customers",
                expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
            },
        );
        expect(deal.status).toBe(200);
        expect(deal.json.data.entitlements.limits.maxStaff).toBe(10);
        expect(deal.json.data.override).toMatchObject({
            reason: "Launch offer for early customers",
            isActive: true,
        });

        expect((await addReceptionist("desk4@clinic.test")).status).toBe(201);

        expect(
            (await call("DELETE", `/api/platform/organizations/${fx.org.id}/override`, superAdmin))
                .status,
        ).toBe(204);
        expect((await addReceptionist("desk5@clinic.test")).status).toBe(403);
    });

    it("an expired deal stops applying by itself", async () => {
        await call("PUT", `/api/platform/organizations/${fx.org.id}/override`, superAdmin, {
            limits: { maxStaff: null },
            reason: "Short trial extension",
        });
        await prisma.organizationOverride.update({
            where: { organizationId: fx.org.id },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect((await addReceptionist("desk6@clinic.test")).status).toBe(403);
        const view = await call(
            "GET",
            `/api/platform/organizations/${fx.org.id}/entitlements`,
            support,
        );
        expect(view.json.data.override.isActive).toBe(false);
        expect(view.json.data.entitlements.override).toBeNull();
        await prisma.organizationOverride.deleteMany({ where: { organizationId: fx.org.id } });
        await patchPlan({ limits: { maxStaff: null } }); // back to unlimited for the next tests
    });
});

describe("features apply to customers on the very next request", () => {
    it("taking a feature out of the plan blocks it (hiding fields still works); a deal can give it back", async () => {
        const created = await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
            label: "Address",
            type: "TEXT",
        });
        expect(created.status).toBe(201);

        await patchPlan({ featureKeys: FEATURE_KEYS.filter((k) => k !== "CUSTOM_FORM_FIELDS") });
        const blocked = await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
            label: "Blood group",
            type: "TEXT",
        });
        expect(blocked.status).toBe(403);
        expect(blocked.json.error).toMatchObject({
            code: "FEATURE_NOT_IN_PLAN",
            details: { feature: "CUSTOM_FORM_FIELDS" },
        });
        // a downgraded customer can still clean up
        expect(
            (
                await call(
                    "DELETE",
                    `/api/clinics/${fx.skin.id}/form-fields/${created.json.data.field.id}`,
                    owner,
                )
            ).status,
        ).toBe(204);

        // the clinic screen tells the app the feature is gone
        const clinic = await call("GET", `/api/clinics/${fx.skin.id}`, owner);
        expect(clinic.json.data.plan.features).not.toContain("CUSTOM_FORM_FIELDS");

        await call("PUT", `/api/platform/organizations/${fx.org.id}/override`, superAdmin, {
            addFeatureKeys: ["CUSTOM_FORM_FIELDS"],
            reason: "Sales: included in negotiated price",
        });
        expect(
            (
                await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
                    label: "Blood group",
                    type: "TEXT",
                })
            ).status,
        ).toBe(201);
    });

    it("advance booking days: the super admin sets the plan's maximum, the owner picks within it", async () => {
        await prisma.organizationOverride.deleteMany({ where: { organizationId: fx.org.id } });
        const clinicUrl = `/api/clinics/${fx.skin.id}`;

        await patchPlan({ limits: { maxAdvanceBookingDays: 0 } }); // same day only
        const none = await call("PATCH", clinicUrl, owner, { advanceBookingDays: 2 });
        expect(none.status).toBe(403);
        expect(none.json.error).toMatchObject({
            code: "PLAN_LIMIT_REACHED",
            details: { limit: "maxAdvanceBookingDays", max: 0, requested: 2 },
        });
        expect(none.json.error.message).toMatch(/same-day booking only/);

        await patchPlan({ limits: { maxAdvanceBookingDays: 3 } });
        expect((await call("PATCH", clinicUrl, owner, { advanceBookingDays: 2 })).status).toBe(200);
        const over = await call("PATCH", clinicUrl, owner, { advanceBookingDays: 5 });
        expect(over.json.error.message).toMatch(/up to 3 days ahead/);

        // a custom deal can give one customer more
        await call("PUT", `/api/platform/organizations/${fx.org.id}/override`, superAdmin, {
            limits: { maxAdvanceBookingDays: 14 },
            reason: "Hospital-style clinic, books 2 weeks ahead",
        });
        expect((await call("PATCH", clinicUrl, owner, { advanceBookingDays: 14 })).status).toBe(
            200,
        );

        await prisma.organizationOverride.deleteMany({ where: { organizationId: fx.org.id } });
        await patchPlan({ limits: { maxAdvanceBookingDays: null } });
        await call("PATCH", clinicUrl, owner, { advanceBookingDays: 0 });
    });

    it("switching a feature off in the catalogue turns it off for every customer (kill switch)", async () => {
        await patchPlan({ featureKeys: [...FEATURE_KEYS] });
        const off = await call("PATCH", "/api/platform/features/CUSTOM_FORM_FIELDS", superAdmin, {
            isActive: false,
        });
        expect(off.json.data.feature.isActive).toBe(false);
        expect(
            (
                await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
                    label: "Notes",
                    type: "TEXT",
                })
            ).status,
        ).toBe(403);
        await call("PATCH", "/api/platform/features/CUSTOM_FORM_FIELDS", superAdmin, {
            isActive: true,
        });
        expect(
            (
                await call("POST", `/api/clinics/${fx.skin.id}/form-fields`, owner, {
                    label: "Notes",
                    type: "TEXT",
                })
            ).status,
        ).toBe(201);
    });

    it("the super admin adds a new feature to the catalogue and to a plan", async () => {
        const r = await call("POST", "/api/platform/features", superAdmin, {
            key: "prescriptions",
            name: "Digital prescriptions",
            category: "Clinical",
        });
        expect(r.status).toBe(201);
        expect(r.json.data.feature.key).toBe("PRESCRIPTIONS");
        const plan = await patchPlan({ featureKeys: [...FEATURE_KEYS, "PRESCRIPTIONS"] });
        expect(plan.json.data.plan.featureKeys).toContain("PRESCRIPTIONS");
        const features = await call("GET", "/api/platform/features", superAdmin);
        const p = features.json.data.features.find(
            (f: { key: string }) => f.key === "PRESCRIPTIONS",
        );
        expect(p.plans).toEqual(["clinic-2"]);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("changing prices", () => {
    it("a new price is for new buyers; existing customers keep what they signed up at", async () => {
        const r = await call("POST", `/api/platform/plans/${planId}/prices`, superAdmin, {
            interval: "MONTHLY",
            amountPaise: 100000,
        });
        expect(r.status).toBe(201);
        expect(r.json.data.customersKeepingOldPrice).toBe(1);
        const monthly = r.json.data.plan.prices.filter(
            (p: { interval: string }) => p.interval === "MONTHLY",
        );
        expect(
            monthly.map((p: { amountPaise: number; isActive: boolean }) => [
                p.amountPaise,
                p.isActive,
            ]),
        ).toEqual([
            [100000, true],
            [90000, false],
        ]);

        const mehtaSub = await prisma.subscription.findFirstOrThrow({
            where: { organizationId: fx.org.id },
        });
        expect(mehtaSub.pricePaise).toBe(90000); // grandfathered

        const signup = await http.request("/api/auth/staff/signup", {
            method: "POST",
            json: {
                name: "Dr. New",
                email: "new@clinic.test",
                password: "NewDoc@2026",
                organizationName: "New Clinic",
                clinic: { name: "New Clinic" },
                planCode: "clinic-2",
            },
        });
        const newSub = await prisma.subscription.findFirstOrThrow({
            where: { organizationId: signup.json.data.organization.id },
        });
        expect(newSub.pricePaise).toBe(100000);
    });

    it("refuses a 'new' price equal to the current one", async () => {
        const r = await call("POST", `/api/platform/plans/${planId}/prices`, superAdmin, {
            interval: "MONTHLY",
            amountPaise: 100000,
        });
        expect(r.status).toBe(409);
    });

    it("every change is in the audit log under the super admin", async () => {
        const actions = (
            await prisma.auditLog.findMany({
                where: { actorPlatformUserId: fx.superAdmin.id },
                select: { action: true },
            })
        ).map((a) => a.action);
        expect(actions).toEqual(
            expect.arrayContaining([
                "plan.create",
                "plan.update",
                "plan.price.add",
                "feature.create",
                "feature.update",
                "organization.override.put",
                "organization.override.delete",
            ]),
        );
    });
});
