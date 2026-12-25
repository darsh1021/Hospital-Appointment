import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Socket, io } from "socket.io-client";
import { createApp } from "../../src/app.js";
import type { SmsMessage } from "../../src/integrations/sms.js";
import { createRealtime } from "../../src/realtime/socket.server.js";
import { createApiRouter } from "../../src/routes/index.js";
import { localDate } from "../../src/utils/time.js";
import { serve } from "../helpers/server.js";
import { PASSWORD, prisma, resetDatabase, seedFixture } from "./helpers.js";

/**
 * Real socket.io clients against a real server: who may watch what, and that a tap on the
 * doctor's tablet reaches the reception screen, the patient's phone and the tracking page.
 */

const outbox: SmsMessage[] = [];
let http: Awaited<ReturnType<typeof serve>>;
let realtime: ReturnType<typeof createRealtime>;
let fx: Awaited<ReturnType<typeof seedFixture>>;
const tokens: Record<string, string> = {}; // access tokens
const tok: Record<string, { id: string; tokenNumber: number; publicCode: string }> = {};
let sessionId = "";
const sockets: Socket[] = [];

const today = () => localDate(new Date(), "Asia/Kolkata");

beforeAll(async () => {
    await resetDatabase();
    fx = await seedFixture();
    http = await serve(
        createApp({
            apiRouter: createApiRouter({ sms: { send: async (m) => void outbox.push(m) } }),
        }),
    );
    realtime = createRealtime(http.server, { corsOrigins: ["http://localhost:5173"] });

    await prisma.doctorSchedule.createMany({
        data: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
            clinicId: fx.skin.id,
            doctorId: fx.mehtaDoctor.id,
            weekday,
            startMinute: 0,
            endMinute: 1440,
        })),
    });
    tokens.doctor = await staffToken("dr.mehta@clinic.test");
    tokens.riya = await staffToken("riya@clinic.test");
    tokens.shah = await staffToken("dr.shah@clinic.test");
    tokens.esha = await patientToken("9866600001");
    tokens.other = await patientToken("9866600002");

    for (const [key, name, phone] of [
        ["A", "Anil", "9866600011"],
        ["B", "Bharat", "9866600012"],
    ]) {
        const r = await http.request(`/api/clinics/${fx.skin.id}/tokens`, {
            method: "POST",
            headers: bearer(tokens.riya),
            json: { doctorId: fx.mehtaDoctor.id, start: "00:00", patient: { name, phone } },
        });
        tok[key] = r.json.data.token;
    }
    const e = await http.request("/api/public/clinics/mehta-skin-clinic/bookings", {
        method: "POST",
        headers: bearer(tokens.esha),
        json: {
            doctorId: fx.mehtaDoctor.id,
            date: today(),
            start: "00:00",
            patient: { name: "Esha" },
        },
    });
    tok.E = e.json.data.token;
    sessionId = (await prisma.token.findUniqueOrThrow({ where: { id: tok.A.id } })).sessionId;
    await sleep(300); // let the booking announcements pass before sockets connect
});

afterAll(async () => {
    for (const s of sockets) s.disconnect();
    await realtime.close();
    await http.close();
    await prisma.$disconnect();
});

const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const staffToken = async (identifier: string) =>
    (
        await http.request("/api/auth/staff/login", {
            method: "POST",
            json: { identifier, password: PASSWORD },
        })
    ).json.data.accessToken as string;
const patientToken = async (phone: string) => {
    const req = await http.request("/api/auth/patient/otp/request", {
        method: "POST",
        json: { phone },
    });
    const ver = await http.request("/api/auth/patient/otp/verify", {
        method: "POST",
        json: { challengeId: req.json.data.challengeId, code: outbox.at(-1)!.vars.code },
    });
    return ver.json.data.accessToken as string;
};

/** Connect a socket.io client (resolves once connected, rejects with the server's error). */
const connect = (auth?: { token: string; kind: "staff" | "patient" }) =>
    new Promise<Socket>((resolve, reject) => {
        const s = io(http.base, {
            auth: auth ?? {},
            transports: ["websocket"],
            reconnection: false,
            forceNew: true,
        });
        sockets.push(s);
        s.on("connect", () => resolve(s));
        s.on("connect_error", (err) => reject(err));
    });
const emit = (s: Socket, event: string, payload: unknown) =>
    new Promise<{ ok: boolean; data?: any; room?: string; error?: { code: string } }>((resolve) =>
        s.emit(event, payload, resolve),
    );
/** Collect every message of `event` a socket receives from now on. */
const record = (s: Socket, event: string) => {
    const got: any[] = [];
    s.on(event, (m) => got.push(m));
    return got;
};
const waitFor = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error("timed out waiting for a live update");
        await sleep(20);
    }
};
const press = (action: string, json: unknown = {}) =>
    http.request(`/api/clinics/${fx.skin.id}/queue/sessions/${sessionId}/${action}`, {
        method: "POST",
        headers: bearer(tokens.doctor),
        json,
    });

// ─────────────────────────────────────────────────────────────────────────────
describe("who may connect and watch", () => {
    it("a bad or expired token can't connect", async () => {
        await expect(connect({ token: "not-a-jwt", kind: "staff" })).rejects.toThrow();
        // a patient token presented as staff is refused too
        await expect(connect({ token: tokens.esha, kind: "staff" })).rejects.toThrow();
    });

    it("staff of the clinic watch a session and get the queue straight away", async () => {
        const s = await connect({ token: tokens.riya, kind: "staff" });
        const r = await emit(s, "queue:watch", { clinicId: fx.skin.id, sessionId });
        expect(r.ok).toBe(true);
        expect(r.room).toBe(`session:${sessionId}`);
        expect(r.data.waiting.map((w: { tokenNumber: number }) => w.tokenNumber)).toEqual([
            1, 2, 3,
        ]);
    });

    it("staff of another clinic can't watch it (and can't tell it exists)", async () => {
        const s = await connect({ token: tokens.shah, kind: "staff" });
        expect(
            (await emit(s, "queue:watch", { clinicId: fx.skin.id, sessionId })).error?.code,
        ).toBe("NOT_FOUND");
        expect((await emit(s, "clinic:watch", { clinicId: fx.skin.id })).error?.code).toBe(
            "NOT_FOUND",
        );
        // a session id from another clinic under a clinic they DO work at
        expect(
            (await emit(s, "queue:watch", { clinicId: fx.dental.id, sessionId })).error?.code,
        ).toBe("NOT_FOUND");
    });

    it("a patient watches only their own token", async () => {
        const mine = await connect({ token: tokens.esha, kind: "patient" });
        const ok = await emit(mine, "token:watch", { tokenId: tok.E.id });
        expect(ok.ok).toBe(true);
        expect(ok.data).toMatchObject({ token: { tokenNumber: 3 }, patientsAhead: 2 });
        expect((await emit(mine, "token:watch", { tokenId: tok.A.id })).error?.code).toBe(
            "NOT_FOUND",
        );
        expect(
            (await emit(mine, "queue:watch", { clinicId: fx.skin.id, sessionId })).error?.code,
        ).toBe("UNAUTHORIZED");
    });

    it("anyone can follow a tracking code (no names), but not watch the staff queue", async () => {
        const guest = await connect();
        const r = await emit(guest, "track:watch", { code: tok.E.publicCode.toLowerCase() });
        expect(r.ok).toBe(true);
        expect(JSON.stringify(r.data)).not.toMatch(/Anil|Bharat/);
        expect((await emit(guest, "track:watch", { code: "ZZZZZZ" })).error?.code).toBe(
            "NOT_FOUND",
        );
        expect(
            (await emit(guest, "queue:watch", { clinicId: fx.skin.id, sessionId })).error?.code,
        ).toBe("UNAUTHORIZED");
    });
});

describe("a tap on the doctor's tablet reaches every screen", () => {
    it("Next: one update each for reception, the day board, the patient and the tracking page", async () => {
        const reception = await connect({ token: tokens.riya, kind: "staff" });
        await emit(reception, "queue:watch", { clinicId: fx.skin.id, sessionId });
        const board = await connect({ token: tokens.riya, kind: "staff" });
        await emit(board, "clinic:watch", { clinicId: fx.skin.id });
        const phone = await connect({ token: tokens.esha, kind: "patient" });
        await emit(phone, "token:watch", { tokenId: tok.E.id });
        const guest = await connect();
        await emit(guest, "track:watch", { code: tok.E.publicCode });
        const outsider = await connect({ token: tokens.other, kind: "patient" });

        const queueUpdates = record(reception, "queue:update");
        const boardChanges = record(board, "clinic:changed");
        const phoneUpdates = record(phone, "token:update");
        const guestUpdates = record(guest, "token:update");
        const leaked = record(outsider, "token:update");

        expect((await press("next")).status).toBe(200); // starts the session + calls #1
        await waitFor(
            () => queueUpdates.length > 0 && phoneUpdates.length > 0 && guestUpdates.length > 0,
        );
        await sleep(300); // anything else would have arrived by now

        expect(queueUpdates).toHaveLength(1); // STARTED + CALLED merged into one push
        expect(queueUpdates[0]).toMatchObject({ sessionId, action: "CALLED" });
        expect(queueUpdates[0].queue.current).toMatchObject({
            tokenNumber: 1,
            patientName: "Anil",
        });
        expect(boardChanges).toHaveLength(1);
        expect(boardChanges[0]).toMatchObject({ sessionId, action: "CALLED" });
        expect(phoneUpdates[0].view).toMatchObject({
            nowServing: 1,
            patientsAhead: 1,
            message: "You are 2nd in line.",
        });
        expect(guestUpdates[0].view).toMatchObject({ nowServing: 1 });
        expect(leaked).toHaveLength(0); // other patients get nothing
    });

    it("a new booking and a check-in update the reception screen too", async () => {
        const reception = await connect({ token: tokens.riya, kind: "staff" });
        await emit(reception, "queue:watch", { clinicId: fx.skin.id, sessionId });
        const updates = record(reception, "queue:update");

        await http.request(`/api/clinics/${fx.skin.id}/tokens`, {
            method: "POST",
            headers: bearer(tokens.riya),
            json: {
                doctorId: fx.mehtaDoctor.id,
                start: "00:00",
                patient: { name: "Chitra", phone: "9866600013" },
            },
        });
        await waitFor(() => updates.length >= 1);
        expect(updates[0].action).toBe("BOOKED");
        expect(updates[0].queue.waiting.map((w: { tokenNumber: number }) => w.tokenNumber)).toEqual(
            [2, 3, 4],
        );

        await http.request(`/api/clinics/${fx.skin.id}/tokens/${tok.E.id}/check-in`, {
            method: "POST",
            headers: bearer(tokens.riya),
            json: {},
        });
        await waitFor(() => updates.length >= 2);
        expect(updates[1].action).toBe("CHECKED_IN");
        expect(
            updates[1].queue.waiting.find((w: { tokenNumber: number }) => w.tokenNumber === 3)
                .atClinic,
        ).toBe(true);
    });

    it("the patient's own turn: 'please go in'", async () => {
        const phone = await connect({ token: tokens.esha, kind: "patient" });
        await emit(phone, "token:watch", { tokenId: tok.E.id });
        const updates = record(phone, "token:update");
        await press("next"); // Bharat
        await waitFor(() => updates.length >= 1);
        await press("next"); // Esha
        await waitFor(() => updates.some((u) => u.view.token.status === "IN_CONSULTATION"));
        expect(updates.at(-1).view).toMatchObject({
            patientsAhead: 0,
            message: "It's your turn. Please go in.",
        });
    });

    it("when the owner switches public tracking off, the tracking page stops getting updates", async () => {
        const guest = await connect();
        expect((await emit(guest, "track:watch", { code: tok.E.publicCode })).ok).toBe(true);
        const stopped = record(guest, "track:stopped");
        const updates = record(guest, "token:update");

        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { publicTrackingEnabled: false },
        });
        await press("next");
        await waitFor(() => stopped.length === 1);
        expect(updates).toHaveLength(0);
        expect((await emit(guest, "track:watch", { code: tok.E.publicCode })).error?.code).toBe(
            "FORBIDDEN",
        );
        await prisma.clinic.update({
            where: { id: fx.skin.id },
            data: { publicTrackingEnabled: true },
        });
    });

    it("after unwatch, no more updates", async () => {
        const s = await connect({ token: tokens.riya, kind: "staff" });
        const { room } = await emit(s, "queue:watch", { clinicId: fx.skin.id, sessionId });
        await emit(s, "unwatch", { room });
        const updates = record(s, "queue:update");
        await press("pause", { reason: "Tea", minutes: 10 });
        await sleep(400);
        expect(updates).toHaveLength(0);
        await press("resume");
    });
});
