import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { createApiRouter } from "../../src/routes/index.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/** Staff "forgot password": a code by SMS to the mobile on their account, then a new password. */

const outbox: SmsMessage[] = [];
let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({ sms: { send: async (m) => void outbox.push(m) } }),
        }),
    );
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const forgot = (identifier: string) =>
    http.request("/api/auth/staff/password/forgot", { method: "POST", json: { identifier } });
const reset = (json: Record<string, unknown>) =>
    http.request("/api/auth/staff/password/reset", { method: "POST", json });
const login = (identifier: string, password: string) =>
    http.request("/api/auth/staff/login", { method: "POST", json: { identifier, password } });
const fresh = async () => {
    // each test starts outside the per-number / per-network limits
    await prisma.otpChallenge.updateMany({
        data: { ip: null, createdAt: new Date(Date.now() - 3_600_000) },
    });
};

describe("staff forgot password", () => {
    it("sends a reset code by SMS to the mobile on the account (by email or mobile)", async () => {
        await fresh();
        const r = await forgot("riya@clinic.test");
        expect(r.status).toBe(200);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.json.data).toMatchObject({ expiresInSec: 300, resendAfterSec: 30 });
        expect(outbox.at(-1)).toMatchObject({ to: "+919000000003", template: "PASSWORD_RESET" });
        expect(outbox.at(-1)!.vars.code).toMatch(/^\d{6}$/);

        await fresh();
        await forgot("90000 00003");
        expect(outbox.at(-1)!.to).toBe("+919000000003");
    });

    it("gives the same answer for an unknown account (nobody can find out who works where)", async () => {
        await fresh();
        const sent = outbox.length;
        const known = await forgot("riya@clinic.test");
        const unknown = await forgot("nobody@clinic.test");
        expect(unknown.status).toBe(200);
        expect(unknown.json.data.message).toBe(known.json.data.message);
        expect(Object.keys(unknown.json.data).sort()).toEqual(Object.keys(known.json.data).sort());
        expect(outbox.length).toBe(sent + 1); // only the real account got an SMS
        // the made-up challenge can't be used
        const r = await reset({
            challengeId: unknown.json.data.challengeId,
            code: "123456",
            newPassword: "Brand@New2026",
        });
        expect(r.json.error.code).toBe("OTP_EXPIRED");
    });

    it("the code + a new password: old password stops working, every device is logged out", async () => {
        const before = await login("riya@clinic.test", PASSWORD);
        const oldRefresh = before.headers.get("set-cookie")!;
        await fresh();
        const f = await forgot("riya@clinic.test");
        const code = outbox.at(-1)!.vars.code;

        const r = await reset({
            challengeId: f.json.data.challengeId,
            code,
            newPassword: "Riya@Desk2026",
        });
        expect(r.status).toBe(200);
        expect(r.json.data).toMatchObject({ reset: true, loginWith: "riya@clinic.test" });
        expect(r.json.data.endedSessions).toBeGreaterThanOrEqual(1);

        expect((await login("riya@clinic.test", PASSWORD)).status).toBe(401);
        expect((await login("riya@clinic.test", "Riya@Desk2026")).status).toBe(200);
        const refreshed = await http.request("/api/auth/staff/refresh", {
            method: "POST",
            headers: { cookie: oldRefresh.split(";")[0] },
        });
        expect(refreshed.status).toBe(401);

        // the code works once
        const again = await reset({
            challengeId: f.json.data.challengeId,
            code,
            newPassword: "Another@2026",
        });
        expect(again.json.error.code).toBe("OTP_EXPIRED");
        const audit = await prisma.auditLog.count({
            where: { action: "staff.password.reset_self", entityId: fx.riya.id },
        });
        expect(audit).toBe(1);
    });

    it("a wrong code says how many tries are left; 5 wrong tries kill it", async () => {
        await fresh();
        const f = await forgot("dr.shah@clinic.test");
        const right = outbox.at(-1)!.vars.code;
        const wrong = right === "000000" ? "111111" : "000000";
        const first = await reset({
            challengeId: f.json.data.challengeId,
            code: wrong,
            newPassword: "Shah@Teeth2026",
        });
        expect(first.json.error).toMatchObject({
            code: "OTP_INVALID",
            details: { attemptsLeft: 4 },
        });
        for (let i = 0; i < 4; i++)
            await reset({
                challengeId: f.json.data.challengeId,
                code: wrong,
                newPassword: "Shah@Teeth2026",
            });
        const late = await reset({
            challengeId: f.json.data.challengeId,
            code: right,
            newPassword: "Shah@Teeth2026",
        });
        expect(late.json.error.code).toBe("OTP_EXPIRED");
    });

    it("a weak new password is refused before the code is used up", async () => {
        await fresh();
        const f = await forgot("dr.mehta@clinic.test");
        const code = outbox.at(-1)!.vars.code;
        const weak = await reset({
            challengeId: f.json.data.challengeId,
            code,
            newPassword: "short",
        });
        expect(weak.status).toBe(422);
        expect(weak.json.error.details).toHaveProperty("newPassword");
        const ok = await reset({
            challengeId: f.json.data.challengeId,
            code,
            newPassword: "Mehta@Skin2026",
        });
        expect(ok.status).toBe(200);
    });

    it("asking again too soon is refused (30 s between codes)", async () => {
        await fresh();
        await forgot("dr.shah@clinic.test");
        const r = await forgot("dr.shah@clinic.test");
        expect(r.status).toBe(429);
    });

    it("an account with no mobile, or a disabled one, gets no SMS (the owner can still reset it)", async () => {
        await fresh();
        await prisma.user.create({
            data: { name: "No Phone", email: "nophone@clinic.test", passwordHash: "x" },
        });
        const sent = outbox.length;
        expect((await forgot("nophone@clinic.test")).status).toBe(200);
        await prisma.user.update({ where: { id: fx.shah.id }, data: { isActive: false } });
        await fresh();
        expect((await forgot("dr.shah@clinic.test")).status).toBe(200);
        expect(outbox.length).toBe(sent);
        await prisma.user.update({ where: { id: fx.shah.id }, data: { isActive: true } });
    });

    it("a code for a number that has since changed owner is refused", async () => {
        await fresh();
        const f = await forgot("riya@clinic.test");
        const code = outbox.at(-1)!.vars.code;
        await prisma.user.update({ where: { id: fx.riya.id }, data: { phone: "+919000000099" } });
        const r = await reset({
            challengeId: f.json.data.challengeId,
            code,
            newPassword: "Taken@Over2026",
        });
        expect(r.json.error.code).toBe("OTP_EXPIRED");
        await prisma.user.update({ where: { id: fx.riya.id }, data: { phone: "+919000000003" } });
    });
});
