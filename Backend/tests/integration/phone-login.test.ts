import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { createApiRouter } from "../../src/routes/index.js";
import { localDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { prisma, resetDatabase, seedFixture } from "./helpers.js";

/**
 * TEMPORARY patient login with a mobile number only (PATIENT_LOGIN_MODE=PHONE_ONLY), used until
 * an SMS provider is set up, and the normal OTP mode where it is switched off.
 */

const outbox: SmsMessage[] = [];
let phoneOnly: Awaited<ReturnType<typeof serve>>;
let otpOnly: Awaited<ReturnType<typeof serve>>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
const today = () => localDate(new Date(), "Asia/Kolkata");

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    const sms = { send: async (m: SmsMessage) => void outbox.push(m) };
    phoneOnly = await serve(
        createApp({ apiRouter: createApiRouter({ sms, patientLoginMode: "PHONE_ONLY" }) }),
    );
    otpOnly = await serve(
        createApp({ apiRouter: createApiRouter({ sms, patientLoginMode: "OTP" }) }),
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
});
afterAll(async () => {
    await phoneOnly.close();
    await otpOnly.close();
    await prisma.$disconnect();
});

const phoneLogin = (srv: typeof phoneOnly, phone: string) =>
    srv.request("/api/auth/patient/phone-login", { method: "POST", json: { phone } });

describe("phone-only mode (temporary, until SMS is set up)", () => {
    it("the app is told which login screen to show", async () => {
        const r = await phoneOnly.request("/api/auth/patient/config");
        expect(r.json.data).toEqual({ loginMode: "PHONE_ONLY", otp: null });
    });

    it("mobile number → logged in straight away (no SMS sent); the number stays unverified", async () => {
        const r = await phoneLogin(phoneOnly, "98888 00001");
        expect(r.status).toBe(200);
        expect(r.json.data.accessToken).toBeTruthy();
        expect(r.json.data.account).toMatchObject({
            phone: "+919888800001",
            isNew: true,
            verified: false,
        });
        expect(r.headers.get("set-cookie")).toMatch(/cq_rt_patient=/);
        expect(outbox).toHaveLength(0);
        const account = await prisma.patientAccount.findUniqueOrThrow({
            where: { phone: "+919888800001" },
        });
        expect(account.verifiedAt).toBeNull();
    });

    it("then books with name and the clinic's questions, exactly like after OTP", async () => {
        const { json } = await phoneLogin(phoneOnly, "9888800001");
        expect(json.data.account.isNew).toBe(false);
        const auth = { authorization: `Bearer ${json.data.accessToken}` };
        const book = await phoneOnly.request("/api/public/clinics/mehta-skin-clinic/bookings", {
            method: "POST",
            headers: auth,
            json: {
                doctorId: fx.mehtaDoctor.id,
                date: today(),
                start: "00:00",
                patient: { name: "Priya Nair", gender: "FEMALE" },
            },
        });
        expect(book.status).toBe(201);
        expect(book.json.data.token).toMatchObject({
            tokenNumber: 1,
            patient: { name: "Priya Nair" },
        });

        const mine = await phoneOnly.request("/api/patient/tokens", { headers: auth });
        expect(mine.json.data.tokens).toHaveLength(1);
        const live = await phoneOnly.request(
            `/api/patient/tokens/${book.json.data.token.id}/live`,
            { headers: auth },
        );
        expect(live.json.data.token.tokenNumber).toBe(1);
    });

    it("refuses an invalid number", async () => {
        const r = await phoneLogin(phoneOnly, "12345");
        expect(r.status).toBe(422);
        expect(r.json.error.details).toHaveProperty("phone");
    });

    it("OTP still works in this mode, and verifies the number", async () => {
        const req = await phoneOnly.request("/api/auth/patient/otp/request", {
            method: "POST",
            json: { phone: "9888800001" },
        });
        const ver = await phoneOnly.request("/api/auth/patient/otp/verify", {
            method: "POST",
            json: { challengeId: req.json.data.challengeId, code: outbox.at(-1)!.vars.code },
        });
        expect(ver.status).toBe(200);
        const account = await prisma.patientAccount.findUniqueOrThrow({
            where: { phone: "+919888800001" },
        });
        expect(account.verifiedAt).not.toBeNull();
        expect((await phoneLogin(phoneOnly, "9888800001")).json.data.account.verified).toBe(true);
    });

    it("one network can't step through many numbers (20 logins / 15 min)", async () => {
        let last = 0;
        for (let i = 0; i < 21; i++)
            last = (await phoneLogin(phoneOnly, `97777000${String(i).padStart(2, "0")}`)).status;
        expect(last).toBe(429);
    });
});

describe("OTP mode (the normal setting)", () => {
    it("phone-only login is switched off", async () => {
        const r = await phoneLogin(otpOnly, "9888800099");
        expect(r.status).toBe(403);
        expect(r.json.error.details).toEqual({ loginMode: "OTP" });
        expect(await prisma.patientAccount.count({ where: { phone: "+919888800099" } })).toBe(0);
    });

    it("the app is told to show the OTP screen", async () => {
        const r = await otpOnly.request("/api/auth/patient/config");
        expect(r.json.data).toEqual({
            loginMode: "OTP",
            otp: { length: 6, expiresInSec: 300, resendAfterSec: 30 },
        });
    });
});
