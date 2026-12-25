import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { createApp } from "../../src/app.js";
import { requirePlatform } from "../../src/middleware/index.js";
import { createApiRouter } from "../../src/routes/index.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { ok } from "../../src/utils/http.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, cookiesFrom, prisma, resetDatabase, seedFixture } from "./helpers.js";

// Capture SMS instead of sending them, so tests can read the OTP.
const outbox: SmsMessage[] = [];
const lastCode = () => outbox[outbox.length - 1]?.vars.code;

const api = createApiRouter({ sms: { send: async (m) => void outbox.push(m) } });
const probe = Router();
probe.get("/platform/probe", requirePlatform, (_req, res) => ok(res, { inside: true }));
api.use(probe);

let http: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(createApp({ apiRouter: api }));
});
afterAll(async () => {
    await http.close();
    await prisma.$disconnect();
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const staffLogin = (identifier: string, password = PASSWORD) =>
    http.request("/api/auth/staff/login", { method: "POST", json: { identifier, password } });

// ─────────────────────────────────────────────────────────────────────────────
describe("staff login", () => {
    it("logs in with email: access token in JSON, refresh token in a locked-down cookie", async () => {
        const r = await staffLogin("dr.mehta@clinic.test");
        expect(r.status).toBe(200);
        expect(r.json.data.accessToken).toMatch(/^ey/);
        expect(r.json.data).not.toHaveProperty("refreshToken"); // never readable by page JavaScript
        expect(r.headers.get("cache-control")).toBe("no-store");

        const cookie = r.headers.getSetCookie().find((c) => c.startsWith("cq_rt_staff="))!;
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/SameSite=Strict/i);
        expect(cookie).toMatch(/Path=\/api\/auth\/staff/);
    });

    it("returns the clinics the owner can switch between, with roles", async () => {
        const r = await staffLogin("dr.mehta@clinic.test");
        const clinics = r.json.data.clinics as {
            clinicName: string;
            roles: string[];
            orgRole: string;
            doctorId: string | null;
        }[];
        expect(clinics.map((c) => c.clinicName)).toEqual([
            "Mehta Dental Clinic",
            "Mehta Skin Clinic",
        ]);
        const skin = clinics.find((c) => c.clinicName === "Mehta Skin Clinic")!;
        expect(skin.roles.sort()).toEqual(["ADMIN", "DOCTOR"]);
        expect(skin).toMatchObject({ orgRole: "OWNER", doctorId: fx.mehtaDoctor.id });
        expect(r.json.data.organizations).toEqual([
            { id: fx.org.id, name: "Mehta Healthcare", role: "OWNER" },
        ]);
    });

    it("a receptionist only sees her own clinic", async () => {
        const r = await staffLogin("riya@clinic.test");
        expect(r.json.data.clinics).toHaveLength(1);
        expect(r.json.data.clinics[0]).toMatchObject({
            clinicName: "Mehta Skin Clinic",
            roles: ["RECEPTIONIST"],
            orgRole: null,
        });
    });

    it("logs in with a mobile number typed any way", async () => {
        for (const phone of ["9000000003", "+91 90000 00003", "09000000003"]) {
            expect((await staffLogin(phone)).status).toBe(200);
        }
    });

    it("wrong password, unknown account and disabled account all get the same answer", async () => {
        const wrong = await staffLogin("riya@clinic.test", "Wrong@1234");
        const unknown = await staffLogin("nobody@clinic.test");
        await prisma.user.update({ where: { id: fx.shah.id }, data: { isActive: false } });
        const disabled = await staffLogin("dr.shah@clinic.test");
        await prisma.user.update({ where: { id: fx.shah.id }, data: { isActive: true } });

        for (const r of [wrong, unknown, disabled]) {
            expect(r.status).toBe(401);
            expect(r.json.error).toMatchObject({
                code: "INVALID_CREDENTIALS",
                message: "Wrong email/mobile or password.",
            });
        }
    });

    it("upgrades an old bcrypt password hash to argon2id on login", async () => {
        await prisma.user.update({
            where: { id: fx.shah.id },
            data: { passwordHash: await bcrypt.hash(PASSWORD, 4) },
        });
        expect((await staffLogin("dr.shah@clinic.test")).status).toBe(200);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: fx.shah.id } });
        expect(after.passwordHash).toMatch(/^\$argon2id\$/);
        expect(after.lastLoginAt).not.toBeNull();
    });
});

describe("staff sessions", () => {
    it("/me works with the access token", async () => {
        const login = await staffLogin("riya@clinic.test");
        const me = await http.request("/api/auth/staff/me", {
            headers: bearer(login.json.data.accessToken),
        });
        expect(me.status).toBe(200);
        expect(me.json.data.user).toMatchObject({ name: "Riya Patil", email: "riya@clinic.test" });
        expect(me.json.data.user).not.toHaveProperty("passwordHash");
    });

    it("refresh rotates the token: the new one works, the old one is dead", async () => {
        const login = await staffLogin("riya@clinic.test");
        const oldCookie = cookiesFrom(login.headers);

        const first = await http.request("/api/auth/staff/refresh", {
            method: "POST",
            headers: { cookie: oldCookie },
        });
        expect(first.status).toBe(200);
        const newCookie = cookiesFrom(first.headers);
        expect(newCookie).not.toBe(oldCookie);
        expect(
            (
                await http.request("/api/auth/staff/me", {
                    headers: bearer(first.json.data.accessToken),
                })
            ).status,
        ).toBe(200);

        const replay = await http.request("/api/auth/staff/refresh", {
            method: "POST",
            headers: { cookie: oldCookie },
        });
        expect(replay.status).toBe(401);
        expect(
            (
                await http.request("/api/auth/staff/refresh", {
                    method: "POST",
                    headers: { cookie: newCookie },
                })
            ).status,
        ).toBe(200);
    });

    it("refresh without a cookie, or with a forged one, is rejected", async () => {
        expect((await http.request("/api/auth/staff/refresh", { method: "POST" })).status).toBe(
            401,
        );
        expect(
            (
                await http.request("/api/auth/staff/refresh", {
                    method: "POST",
                    headers: { cookie: "cq_rt_staff=garbage" },
                })
            ).status,
        ).toBe(401);
    });

    it("logout ends the session at once: the still-unexpired access token stops working", async () => {
        const login = await staffLogin("riya@clinic.test");
        const token = login.json.data.accessToken;
        const out = await http.request("/api/auth/staff/logout", {
            method: "POST",
            headers: { cookie: cookiesFrom(login.headers) },
        });
        expect(out.status).toBe(204);
        expect(out.headers.getSetCookie().join()).toMatch(/cq_rt_staff=;/); // cookie cleared
        expect((await http.request("/api/auth/staff/me", { headers: bearer(token) })).status).toBe(
            401,
        );
    });

    it("logout-all ends every other device but keeps this one", async () => {
        const phone = await staffLogin("dr.shah@clinic.test");
        const laptop = await staffLogin("dr.shah@clinic.test");
        const r = await http.request("/api/auth/staff/logout-all", {
            method: "POST",
            headers: bearer(laptop.json.data.accessToken),
        });
        expect(r.json.data.endedSessions).toBeGreaterThanOrEqual(1);
        expect(
            (
                await http.request("/api/auth/staff/me", {
                    headers: bearer(phone.json.data.accessToken),
                })
            ).status,
        ).toBe(401);
        expect(
            (
                await http.request("/api/auth/staff/me", {
                    headers: bearer(laptop.json.data.accessToken),
                })
            ).status,
        ).toBe(200);
    });
});

describe("change password", () => {
    it("rejects a wrong current password and a weak new one, with field messages", async () => {
        const login = await staffLogin("dr.shah@clinic.test");
        const h = bearer(login.json.data.accessToken);
        const wrong = await http.request("/api/auth/staff/password", {
            method: "POST",
            headers: h,
            json: { currentPassword: "Nope@1234", newPassword: "Better@Pass9" },
        });
        expect(wrong.status).toBe(422);
        expect(wrong.json.error.details).toHaveProperty("currentPassword");

        const weak = await http.request("/api/auth/staff/password", {
            method: "POST",
            headers: h,
            json: { currentPassword: PASSWORD, newPassword: "short" },
        });
        expect(weak.status).toBe(422);
        expect(weak.json.error.details.newPassword).toMatch(/at least 8 characters/);
    });

    it("changes it and logs out every other session", async () => {
        const other = await staffLogin("dr.shah@clinic.test");
        const login = await staffLogin("dr.shah@clinic.test");
        const r = await http.request("/api/auth/staff/password", {
            method: "POST",
            headers: bearer(login.json.data.accessToken),
            json: { currentPassword: PASSWORD, newPassword: "Better@Pass9" },
        });
        expect(r.status).toBe(200);
        expect(
            (
                await http.request("/api/auth/staff/me", {
                    headers: bearer(other.json.data.accessToken),
                })
            ).status,
        ).toBe(401);
        expect((await staffLogin("dr.shah@clinic.test", "Better@Pass9")).status).toBe(200);
        expect((await staffLogin("dr.shah@clinic.test", PASSWORD)).status).toBe(401);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("patient OTP login", () => {
    const PHONE = "98765 43210";
    const requestOtp = (phone = PHONE) =>
        http.request("/api/auth/patient/otp/request", { method: "POST", json: { phone } });
    const verify = (challengeId: string, code: string) =>
        http.request("/api/auth/patient/otp/verify", {
            method: "POST",
            json: { challengeId, code },
        });
    /**
     * Pretend earlier codes were sent a while ago: past the 30 s cooldown and (by default, 11 min)
     * the 3-per-10-minutes window too.
     */
    const ageChallenges = (phone: string, seconds = 660) =>
        prisma.$executeRaw`UPDATE "OtpChallenge" SET "createdAt" = "createdAt" - make_interval(secs => ${seconds}) WHERE phone = ${phone}`;

    // All test requests come from 127.0.0.1: forget earlier tests' sends so the per-IP limit
    // (10 / hour) only sees the current test's requests.
    beforeEach(() => prisma.otpChallenge.updateMany({ data: { ip: null } }));

    it("rejects a number that isn't an Indian mobile", async () => {
        const r = await requestOtp("12345");
        expect(r.status).toBe(422);
        expect(r.json.error.details).toHaveProperty("phone");
    });

    it("sends a code, stores only its hash, and masks the number in the reply", async () => {
        const r = await requestOtp();
        expect(r.status).toBe(200);
        expect(r.json.data).toMatchObject({
            phone: "+91 98XXXXX210",
            expiresInSec: 300,
            resendAfterSec: 30,
        });
        expect(outbox.at(-1)?.to).toBe("+919876543210");

        const row = await prisma.otpChallenge.findUniqueOrThrow({
            where: { id: r.json.data.challengeId },
        });
        expect(row.codeHash).not.toContain(lastCode());
        expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("a wrong code says how many tries are left; the right code logs in and creates the account", async () => {
        await ageChallenges("+919876543210");
        const r = await requestOtp();
        const id = r.json.data.challengeId;
        const code = lastCode()!;
        const wrongCode = code === "000000" ? "111111" : "000000";

        const wrong = await verify(id, wrongCode);
        expect(wrong.status).toBe(400);
        expect(wrong.json.error).toMatchObject({
            code: "OTP_INVALID",
            details: { attemptsLeft: 4 },
        });

        const right = await verify(id, code);
        expect(right.status).toBe(200);
        expect(right.json.data.account).toMatchObject({ phone: "+919876543210", isNew: true });
        expect(right.headers.getSetCookie().join()).toMatch(/cq_rt_patient=.*HttpOnly/i);

        const account = await prisma.patientAccount.findUniqueOrThrow({
            where: { phone: "+919876543210" },
        });
        expect(account.verifiedAt).not.toBeNull();

        // The same code can't be used twice
        expect((await verify(id, code)).json.error.code).toBe("OTP_EXPIRED");
    });

    it("enforces the 30-second resend cooldown with Retry-After", async () => {
        await ageChallenges("+919876543210");
        expect((await requestOtp()).status).toBe(200);
        const again = await requestOtp();
        expect(again.status).toBe(429);
        expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(again.json.error.message).toMatch(/wait \d+ seconds/);
    });

    it("a newer code cancels the older one", async () => {
        await ageChallenges("+919876543210");
        const first = await requestOtp();
        const firstCode = lastCode()!;
        await ageChallenges("+919876543210");
        const second = await requestOtp();

        expect((await verify(first.json.data.challengeId, firstCode)).json.error.code).toBe(
            "OTP_EXPIRED",
        );
        const ok2 = await verify(second.json.data.challengeId, lastCode()!);
        expect(ok2.status).toBe(200);
        expect(ok2.json.data.account.isNew).toBe(false); // second login, same account
    });

    it("after 5 wrong tries the code is dead, even if the 6th guess is right", async () => {
        await prisma.otpChallenge.deleteMany({ where: { phone: "+919811111111" } });
        const r = await requestOtp("9811111111");
        const id = r.json.data.challengeId;
        const code = lastCode()!;
        const wrongCode = code === "000000" ? "111111" : "000000";
        for (let i = 0; i < 4; i++)
            expect((await verify(id, wrongCode)).json.error.code).toBe("OTP_INVALID");
        expect((await verify(id, wrongCode)).json.error.code).toBe("OTP_EXPIRED"); // 5th wrong try
        expect((await verify(id, code)).json.error.code).toBe("OTP_EXPIRED");
    });

    it("expired codes are refused", async () => {
        const r = await requestOtp("9822222222");
        await prisma.otpChallenge.update({
            where: { id: r.json.data.challengeId },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        expect((await verify(r.json.data.challengeId, lastCode()!)).json.error.code).toBe(
            "OTP_EXPIRED",
        );
    });

    it("max 3 codes per number per 10 minutes", async () => {
        const phone = "+919833333333";
        for (let i = 0; i < 3; i++) {
            await ageChallenges(phone, 40);
            expect((await requestOtp("9833333333")).status).toBe(200);
        }
        await ageChallenges(phone, 40);
        const r = await requestOtp("9833333333");
        expect(r.status).toBe(429);
        expect(r.json.error.message).toMatch(/Too many codes/);
    });

    it("max 10 codes per IP per hour, whatever the numbers (stops SMS bombing)", async () => {
        for (let i = 0; i < 10; i++)
            expect((await requestOtp(`97000000${String(i).padStart(2, "0")}`)).status).toBe(200);
        const r = await requestOtp("9700000099");
        expect(r.status).toBe(429);
        expect(r.json.error.code).toBe("RATE_LIMITED");
    });

    it("/me lists the patient's family profiles across clinics; patient tokens can't reach staff routes", async () => {
        await ageChallenges("+919876543210");
        const r = await requestOtp();
        const login = await verify(r.json.data.challengeId, lastCode()!);
        const token = login.json.data.accessToken;
        const accountId = login.json.data.account.id;
        await prisma.patient.createMany({
            data: [
                { clinicId: fx.skin.id, accountId, name: "Rahul Sharma" },
                { clinicId: fx.dental.id, accountId, name: "Anaya Sharma" },
            ],
        });

        const me = await http.request("/api/auth/patient/me", { headers: bearer(token) });
        expect(me.status).toBe(200);
        expect(me.json.data.profiles.map((p: { name: string }) => p.name)).toEqual([
            "Rahul Sharma",
            "Anaya Sharma",
        ]);
        expect((await http.request("/api/auth/staff/me", { headers: bearer(token) })).status).toBe(
            401,
        );
    });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("platform login", () => {
    const login = (body: Record<string, string>) =>
        http.request("/api/platform/auth/login", { method: "POST", json: body });

    it("logs in with email and password, and records the login in the audit log", async () => {
        const r = await login({ email: "superadmin@platform.test", password: PASSWORD });
        expect(r.status).toBe(200);
        expect(r.json.data.user).toEqual({
            id: fx.superAdmin.id,
            name: "Platform Admin",
            email: "superadmin@platform.test",
            role: "SUPER_ADMIN",
        });
        const cookie = r.headers.getSetCookie().find((c) => c.startsWith("cq_rt_platform="))!;
        expect(cookie).toMatch(/Path=\/api\/platform\/auth/);

        const h = bearer(r.json.data.accessToken);
        expect((await http.request("/api/platform/auth/me", { headers: h })).status).toBe(200);
        expect((await http.request("/api/platform/probe", { headers: h })).json.data).toEqual({
            inside: true,
        });

        const audit = await prisma.auditLog.findMany({
            where: { actorPlatformUserId: fx.superAdmin.id },
        });
        expect(audit.map((a) => a.action)).toContain("platform.login");
    });

    it("wrong password and unknown email get the same answer", async () => {
        for (const body of [
            { email: "superadmin@platform.test", password: "Wrong@1234" },
            { email: "nobody@platform.test", password: PASSWORD },
        ]) {
            const r = await login(body);
            expect(r.status).toBe(401);
            expect(r.json.error).toMatchObject({
                code: "INVALID_CREDENTIALS",
                message: "Wrong email or password.",
            });
        }
    });

    it("refresh rotates the token; logout ends the session", async () => {
        const r = await login({ email: "support@platform.test", password: PASSWORD });
        const refresh = await http.request("/api/platform/auth/refresh", {
            method: "POST",
            headers: { cookie: cookiesFrom(r.headers) },
        });
        expect(refresh.status).toBe(200);
        const out = await http.request("/api/platform/auth/logout", {
            method: "POST",
            headers: { cookie: cookiesFrom(refresh.headers) },
        });
        expect(out.status).toBe(204);
        expect(
            (
                await http.request("/api/platform/auth/me", {
                    headers: bearer(refresh.json.data.accessToken),
                })
            ).status,
        ).toBe(401);
    });

    it("platform tokens and clinic tokens never cross", async () => {
        const staff = await staffLogin("dr.mehta@clinic.test");
        expect(
            (
                await http.request("/api/platform/auth/me", {
                    headers: bearer(staff.json.data.accessToken),
                })
            ).status,
        ).toBe(401);
        const pl = await login({ email: "support@platform.test", password: PASSWORD });
        expect(
            (
                await http.request("/api/auth/staff/me", {
                    headers: bearer(pl.json.data.accessToken),
                })
            ).status,
        ).toBe(401);
    });
});

// Runs last: it deliberately trips the per-account lockout.
describe("brute-force protection", () => {
    it("locks an account after 5 failed passwords, from any IP", async () => {
        for (let i = 0; i < 5; i++)
            expect((await staffLogin("dr.mehta@clinic.test", `Wrong@${i}xyz`)).status).toBe(401);
        const locked = await staffLogin("dr.mehta@clinic.test");
        expect(locked.status).toBe(429);
        expect(locked.json.error.message).toMatch(/Too many failed logins/);
        expect((await staffLogin("riya@clinic.test")).status).toBe(200); // other accounts unaffected
    });
});
