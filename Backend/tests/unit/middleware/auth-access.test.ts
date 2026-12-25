import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Router } from "express";
import { createApp } from "../../../src/app.js";
import { type AuthStore, createAuth } from "../../../src/middleware/auth.js";
import {
    type ClinicAccessFacts,
    type ClinicAccessStore,
    createClinicAccess,
    decideClinicAccess,
    subscriptionState,
} from "../../../src/middleware/clinicAccess.js";
import { signAccessToken } from "../../../src/utils/jwt.js";
import { ok } from "../../../src/utils/http.js";
import { serve } from "../../helpers/server.js";

// ── Fake data: the Mehta Healthcare story from the seed ──────────────────────
const SKIN = "clskinclinic000000000001";
const DENTAL = "cldentalclinic0000000001";
const NOW = new Date("2026-12-22T05:00:00Z");

const sessions = {
    staff: new Map([
        ["s-mehta", { userId: "u-mehta", name: "Dr. Priya Mehta" }],
        ["s-riya", { userId: "u-riya", name: "Riya Patil" }],
        ["s-shah", { userId: "u-shah", name: "Dr. Rohan Shah" }],
    ]),
    revoked: new Set(["s-revoked"]),
};

const authStore: AuthStore = {
    async findStaffSession(sid, userId) {
        const s = sessions.staff.get(sid);
        return s && s.userId === userId && !sessions.revoked.has(sid)
            ? { name: s.name, mustChangePassword: false }
            : null;
    },
    async findPatientSession(sid, accountId) {
        return sid === "s-rahul" && accountId === "pa-rahul" ? { phone: "+919876543210" } : null;
    },
    async findPlatformSession(sid, id) {
        if (sid === "s-super" && id === "pu-super")
            return { name: "Owner", role: "SUPER_ADMIN" as const };
        if (sid === "s-support" && id === "pu-support")
            return { name: "Support", role: "SUPPORT" as const };
        return null;
    },
};

let subscription: ClinicAccessFacts["subscription"] = { status: "ACTIVE", trialEndsAt: null };

const clinics: Record<string, { name: string }> = {
    [SKIN]: { name: "Mehta Skin Clinic" },
    [DENTAL]: { name: "Mehta Dental Clinic" },
};
const links: Record<string, Pick<ClinicAccessFacts, "orgRole" | "staffRoles" | "doctorId">> = {
    [`${SKIN}:u-mehta`]: { orgRole: "OWNER", staffRoles: ["DOCTOR"], doctorId: "doc-mehta" },
    [`${DENTAL}:u-mehta`]: { orgRole: "OWNER", staffRoles: [], doctorId: null },
    [`${SKIN}:u-riya`]: { orgRole: null, staffRoles: ["RECEPTIONIST"], doctorId: null },
    [`${DENTAL}:u-shah`]: { orgRole: null, staffRoles: ["DOCTOR"], doctorId: "doc-shah" },
};

const clinicStore: ClinicAccessStore = {
    async loadFacts(clinicId, userId) {
        const c = clinics[clinicId];
        if (!c) return null;
        const link = links[`${clinicId}:${userId}`] ?? {
            orgRole: null,
            staffRoles: [],
            doctorId: null,
        };
        return {
            clinic: {
                id: clinicId,
                organizationId: "org-mehta",
                name: c.name,
                timezone: "Asia/Kolkata",
                isActive: true,
                organizationActive: true,
            },
            ...link,
            subscription,
        };
    },
};

const { requireStaff, requirePatient, optionalPatient, requirePlatform, requirePlatformRole } =
    createAuth(authStore, { clock: () => NOW });
const { requireClinicAccess } = createClinicAccess(clinicStore, () => NOW);

const router = Router();
router.get("/me", requireStaff, (req, res) => ok(res, req.auth));
router.get("/patient/me", requirePatient, (req, res) => ok(res, req.auth));
router.get("/public/track", optionalPatient, (req, res) => ok(res, { loggedIn: !!req.auth }));
router.get("/platform/revenue", requirePlatform, requirePlatformRole("FINANCE"), (_req, res) =>
    ok(res, { revenue: 212400 }),
);
router.get("/clinics/:clinicId/queue", requireStaff, requireClinicAccess(), (req, res) =>
    ok(res, req.clinicAccess),
);
router.post(
    "/clinics/:clinicId/tokens",
    requireStaff,
    requireClinicAccess({ roles: ["RECEPTIONIST", "ADMIN"] }),
    (_req, res) => ok(res, { booked: true }),
);
router.post(
    "/clinics/:clinicId/billing/pay",
    requireStaff,
    requireClinicAccess({ orgRoles: ["OWNER"], allowInactiveSubscription: true }),
    (_req, res) => ok(res, { paid: true }),
);

const staff = (sub: string, sid: string) => ({
    authorization: `Bearer ${signAccessToken({ sub, aud: "staff", sid })}`,
});
const MEHTA = staff("u-mehta", "s-mehta");
const RIYA = staff("u-riya", "s-riya");
const SHAH = staff("u-shah", "s-shah");

let api: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
    api = await serve(createApp({ apiRouter: router }));
});
afterAll(() => api.close());

describe("authentication", () => {
    it("no token → 401", async () => {
        const r = await api.request("/api/me");
        expect(r.status).toBe(401);
        expect(r.json.error.code).toBe("UNAUTHORIZED");
    });

    it("valid staff token → req.auth is set", async () => {
        const r = await api.request("/api/me", { headers: RIYA });
        expect(r.status).toBe(200);
        expect(r.json.data).toEqual({
            kind: "staff",
            id: "u-riya",
            sessionId: "s-riya",
            name: "Riya Patil",
            mustChangePassword: false,
        });
    });

    it("logged-out (revoked) session is rejected immediately, before the token expires", async () => {
        expect(
            (await api.request("/api/me", { headers: staff("u-riya", "s-revoked") })).status,
        ).toBe(401);
    });

    it("a token whose user doesn't match its session is rejected", async () => {
        expect((await api.request("/api/me", { headers: staff("u-mehta", "s-riya") })).status).toBe(
            401,
        );
    });

    it("patient tokens can't call staff routes, and staff tokens can't call patient routes", async () => {
        const patient = {
            authorization: `Bearer ${signAccessToken({ sub: "pa-rahul", aud: "patient", sid: "s-rahul" })}`,
        };
        expect((await api.request("/api/me", { headers: patient })).status).toBe(401);
        expect((await api.request("/api/patient/me", { headers: RIYA })).status).toBe(401);
        expect((await api.request("/api/patient/me", { headers: patient })).json.data.phone).toBe(
            "+919876543210",
        );
    });

    it("optional patient login: anonymous is fine, a broken token is not", async () => {
        expect((await api.request("/api/public/track")).json.data).toEqual({ loggedIn: false });
        expect(
            (await api.request("/api/public/track", { headers: { authorization: "Bearer junk" } }))
                .status,
        ).toBe(401);
    });

    it("platform routes: needs a platform token AND the right role (super admin always passes)", async () => {
        const platform = (sub: string, sid: string) => ({
            authorization: `Bearer ${signAccessToken({ sub, aud: "platform", sid })}`,
        });
        expect((await api.request("/api/platform/revenue", { headers: MEHTA })).status).toBe(401); // clinic owner ≠ platform staff
        expect(
            (
                await api.request("/api/platform/revenue", {
                    headers: platform("pu-support", "s-support"),
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await api.request("/api/platform/revenue", {
                    headers: platform("pu-super", "s-super"),
                })
            ).status,
        ).toBe(200);
    });
});

describe("clinic access (multi-clinic isolation)", () => {
    it("owner can open both clinics; counts as ADMIN, plus DOCTOR where they practise", async () => {
        const skin = await api.request(`/api/clinics/${SKIN}/queue`, { headers: MEHTA });
        expect(skin.status).toBe(200);
        expect(skin.json.data).toMatchObject({
            orgRole: "OWNER",
            doctorId: "doc-mehta",
            clinicName: "Mehta Skin Clinic",
        });
        expect(skin.json.data.roles.sort()).toEqual(["ADMIN", "DOCTOR"]);
        expect((await api.request(`/api/clinics/${DENTAL}/queue`, { headers: MEHTA })).status).toBe(
            200,
        );
    });

    it("skin receptionist cannot see the dental clinic: 404, not 403 (doesn't reveal it exists)", async () => {
        expect((await api.request(`/api/clinics/${SKIN}/queue`, { headers: RIYA })).status).toBe(
            200,
        );
        const r = await api.request(`/api/clinics/${DENTAL}/queue`, { headers: RIYA });
        expect(r.status).toBe(404);
        expect(r.json.error.code).toBe("NOT_FOUND");
    });

    it("role check: a doctor can't book tokens at the reception desk, the receptionist can", async () => {
        const r = await api.request(`/api/clinics/${DENTAL}/tokens`, {
            method: "POST",
            headers: SHAH,
            json: {},
        });
        expect(r.status).toBe(403);
        expect(
            (
                await api.request(`/api/clinics/${SKIN}/tokens`, {
                    method: "POST",
                    headers: RIYA,
                    json: {},
                })
            ).status,
        ).toBe(200);
    });

    it("garbage or unknown clinic ids are 404", async () => {
        expect(
            (await api.request(`/api/clinics/'; DROP TABLE/queue`, { headers: MEHTA })).status,
        ).toBe(404);
        expect(
            (await api.request(`/api/clinics/clunknownclinic00000000001/queue`, { headers: MEHTA }))
                .status,
        ).toBe(404);
    });

    it("suspended subscription: reading works, writing is 402, paying the bill still works", async () => {
        subscription = { status: "SUSPENDED", trialEndsAt: null };
        try {
            expect(
                (await api.request(`/api/clinics/${SKIN}/queue`, { headers: RIYA })).status,
            ).toBe(200);
            const write = await api.request(`/api/clinics/${SKIN}/tokens`, {
                method: "POST",
                headers: RIYA,
                json: {},
            });
            expect(write.status).toBe(402);
            expect(write.json.error).toMatchObject({
                code: "SUBSCRIPTION_INACTIVE",
                details: { subscription: "SUSPENDED" },
            });
            expect(
                (
                    await api.request(`/api/clinics/${SKIN}/billing/pay`, {
                        method: "POST",
                        headers: MEHTA,
                        json: {},
                    })
                ).status,
            ).toBe(200);
            expect(
                (
                    await api.request(`/api/clinics/${SKIN}/billing/pay`, {
                        method: "POST",
                        headers: RIYA,
                        json: {},
                    })
                ).status,
            ).toBe(403);
        } finally {
            subscription = { status: "ACTIVE", trialEndsAt: null };
        }
    });
});

describe("subscription rules", () => {
    it("maps each status to what the clinic may do", () => {
        expect(subscriptionState({ status: "ACTIVE", trialEndsAt: null }, NOW)).toBe("OK");
        expect(
            subscriptionState(
                { status: "TRIALING", trialEndsAt: new Date("2026-12-30T00:00:00Z") },
                NOW,
            ),
        ).toBe("OK");
        expect(
            subscriptionState(
                { status: "TRIALING", trialEndsAt: new Date("2026-12-01T00:00:00Z") },
                NOW,
            ),
        ).toBe("TRIAL_EXPIRED");
        expect(subscriptionState({ status: "PAST_DUE", trialEndsAt: null }, NOW)).toBe("GRACE");
        expect(subscriptionState({ status: "CANCELLED", trialEndsAt: null }, NOW)).toBe(
            "CANCELLED",
        );
        expect(subscriptionState(null, NOW)).toBe("NONE");
    });

    it("a disabled clinic is closed to its staff but still visible to the owner", async () => {
        const base = (await clinicStore.loadFacts(SKIN, "u-riya"))!;
        const disabled = { ...base, clinic: { ...base.clinic, isActive: false } };
        expect(() => decideClinicAccess(disabled, {}, "GET", NOW)).toThrow(/disabled/);
        expect(
            decideClinicAccess({ ...disabled, orgRole: "OWNER" }, {}, "GET", NOW).roles,
        ).toContain("ADMIN");
    });
});
