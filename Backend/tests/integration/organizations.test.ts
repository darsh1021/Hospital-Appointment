import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createApiRouter } from "../../src/routes/index.js";
import { decryptSecret } from "../../src/utils/secretBox.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
let owner: Record<string, string>;

const ACCOUNT = "50100123456789";
const bank = {
    accountHolderName: "Dr. Kavita Rao",
    accountNumber: "5010 0123 4567 89",
    confirmAccountNumber: "50100123456789",
    ifsc: "hdfc0001234",
    bankName: "HDFC Bank",
};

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
    if (r.status !== 200) throw new Error(`login ${identifier}: ${r.status}`);
    return { authorization: `Bearer ${r.json.data.accessToken}` };
};
const call = (method: string, path: string, headers: Record<string, string>, json?: unknown) =>
    http.request(path, { method, headers, json });

// ─────────────────────────────────────────────────────────────────────────────
describe("sign-up with payout details", () => {
    const signup = (json: Record<string, unknown>) =>
        http.request("/api/auth/staff/signup", { method: "POST", json });
    const base = {
        name: "Dr. Kavita Rao",
        email: "kavita@raoskin.test",
        password: "Kavita@2026",
        organizationName: "Rao Skin Care",
        clinic: { name: "Rao Skin Clinic", city: "Pune" },
    };

    it("stores UPI + bank account; the API shows only the last 4 digits", async () => {
        const r = await signup({
            ...base,
            payout: { upiId: "DrKavita@OkICICI", bankAccount: bank },
        });
        expect(r.status).toBe(201);
        expect(r.json.data.organization).toMatchObject({ name: "Rao Skin Care" });
        expect(r.json.data.payoutAccount).toMatchObject({
            upiId: "drkavita@okicici",
            bankAccount: {
                accountHolderName: "Dr. Kavita Rao",
                accountNumber: "••••6789",
                ifsc: "HDFC0001234",
                bankName: "HDFC Bank",
            },
            verificationStatus: "UNVERIFIED",
        });
        expect(r.text).not.toContain(ACCOUNT);

        const row = await prisma.payoutAccount.findUniqueOrThrow({
            where: { organizationId: r.json.data.organization.id },
        });
        expect(row.bankAccountNumberEnc).not.toContain(ACCOUNT);
        expect(decryptSecret(row.bankAccountNumberEnc!, process.env.PAYOUT_ENCRYPTION_KEY!)).toBe(
            ACCOUNT,
        );
    });

    it("payout details are optional at sign-up", async () => {
        const r = await signup({
            ...base,
            email: "nopay@raoskin.test",
            clinic: { name: "Rao Hair Clinic" },
        });
        expect(r.status).toBe(201);
        expect(r.json.data.payoutAccount).toBeNull();
    });

    it("catches typos before money goes to the wrong place", async () => {
        const r = await signup({
            ...base,
            email: "typo@raoskin.test",
            payout: {
                upiId: "drkavita",
                bankAccount: {
                    ...bank,
                    confirmAccountNumber: "50100123456788",
                    ifsc: "HDFC1001234",
                },
            },
        });
        expect(r.status).toBe(422);
        expect(Object.keys(r.json.error.details).sort()).toEqual([
            "body.payout.bankAccount.confirmAccountNumber",
            "body.payout.bankAccount.ifsc",
            "body.payout.upiId",
        ]);
    });

    it("an empty payout object is refused (give UPI or bank)", async () => {
        const r = await signup({ ...base, email: "empty@raoskin.test", payout: {} });
        expect(r.json.error.details).toHaveProperty("body.payout.upiId");
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("organization details", () => {
    const url = () => `/api/organizations/${fx.org.id}`;

    it("the owner sees the organization, plan and payout status", async () => {
        const r = await call("GET", url(), owner);
        expect(r.status).toBe(200);
        expect(r.json.data.organization).toMatchObject({
            name: "Mehta Healthcare",
            activeClinics: 2,
        });
        expect(r.json.data.subscription).toMatchObject({
            status: "ACTIVE",
            plan: { code: "clinic-2", name: "Two clinics" },
        });
        expect(r.json.data.payoutAccount).toBeNull();
        expect(r.json.data.you).toEqual({ orgRole: "OWNER" });
        expect(r.json.data.entitlements).toMatchObject({
            plan: { code: "clinic-2" },
            limits: { maxClinics: 2, maxDoctors: 10, maxStaff: null },
            usage: { maxClinics: 2, maxStaff: 3, maxDoctors: 1 },
        });
        expect(r.json.data.entitlements.features).toContain("CUSTOM_FORM_FIELDS");
    });

    it("updates billing details; GSTIN format is checked", async () => {
        const bad = await call("PATCH", url(), owner, { gstin: "27ABCDE1234" });
        expect(bad.status).toBe(422);
        const good = await call("PATCH", url(), owner, {
            gstin: "27abcde1234f1z5",
            billingPhone: "98111 33333",
        });
        expect(good.status).toBe(200);
        expect(good.json.data.organization).toMatchObject({
            gstin: "27ABCDE1234F1Z5",
            billingPhone: "+919811133333",
        });
    });

    it("clinic-only staff can't see the organization", async () => {
        const riya = await loginAs("riya@clinic.test");
        expect((await call("GET", url(), riya)).status).toBe(404);
        expect((await call("GET", `${url()}/payout-account`, riya)).status).toBe(404);
    });
});

describe("payout account", () => {
    const url = () => `/api/organizations/${fx.org.id}/payout-account`;

    it("changing it needs the owner's password", async () => {
        const none = await call("PUT", url(), owner, { payout: { upiId: "drmehta@okhdfcbank" } });
        expect(none.status).toBe(422);
        expect(none.json.error.details).toHaveProperty("body.password");

        const wrong = await call("PUT", url(), owner, {
            password: "Wrong@1234",
            payout: { upiId: "drmehta@okhdfcbank" },
        });
        expect(wrong.status).toBe(422);
        expect(wrong.json.error.details).toEqual({ password: "Password is wrong." });
        expect(await prisma.payoutAccount.count({ where: { organizationId: fx.org.id } })).toBe(0);
    });

    it("the owner sets UPI + bank; replacing it resets verification and keeps no old number", async () => {
        const first = await call("PUT", url(), owner, {
            password: PASSWORD,
            payout: { upiId: "drmehta@okhdfcbank", bankAccount: bank },
        });
        expect(first.status).toBe(200);
        expect(first.headers.get("cache-control")).toBe("no-store");
        expect(first.json.data.payoutAccount.bankAccount.accountNumber).toBe("••••6789");

        await prisma.payoutAccount.update({
            where: { organizationId: fx.org.id },
            data: { verificationStatus: "VERIFIED" },
        });
        const second = await call("PUT", url(), owner, {
            password: PASSWORD,
            payout: { upiId: "mehtaskin@oksbi" },
        });
        expect(second.json.data.payoutAccount).toMatchObject({
            upiId: "mehtaskin@oksbi",
            bankAccount: null,
            verificationStatus: "UNVERIFIED",
        });
        const row = await prisma.payoutAccount.findUniqueOrThrow({
            where: { organizationId: fx.org.id },
        });
        expect(row.bankAccountNumberEnc).toBeNull();

        const get = await call("GET", url(), owner);
        expect(get.json.data.payoutAccount.upiId).toBe("mehtaskin@oksbi");
    });

    it("the audit log records the change without the account number", async () => {
        const entries = await prisma.auditLog.findMany({
            where: { action: "organization.payout.replace", entityId: fx.org.id },
        });
        expect(entries).toHaveLength(2);
        expect(JSON.stringify(entries.map((e) => e.diff))).not.toContain(ACCOUNT); // ids are BIGINT: not JSON-able
        expect(entries[0].actorUserId).toBe(fx.mehta.id);
    });

    it("an organization admin can see it but only the OWNER can change it", async () => {
        const adminUser = await prisma.user.findUniqueOrThrow({
            where: { email: "riya@clinic.test" },
        });
        await prisma.organizationMember.create({
            data: { userId: adminUser.id, organizationId: fx.org.id, role: "ADMIN" },
        });
        const riyaAdmin = await loginAs("riya@clinic.test");
        expect((await call("GET", url(), riyaAdmin)).status).toBe(200);
        const change = await call("PUT", url(), riyaAdmin, {
            password: PASSWORD,
            payout: { upiId: "riya@okaxis" },
        });
        expect(change.status).toBe(403);
    });
});
