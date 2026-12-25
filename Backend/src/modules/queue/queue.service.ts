import type { Prisma, QueueSession, Token } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import { queueEvents, type QueueChange } from "../../realtime/queue-events.js";
import { AppError, errors } from "../../utils/errors.js";
import {
    QUEUE_POLICY,
    computeDoctorStats,
    effectiveServiceSec,
    estimateEta,
    skipSortKey,
    updateServiceAverage,
    urgentSortKey,
} from "../../utils/queue.js";
import {
    fromDbDate,
    localDate,
    minutesToHHMM,
    toDbDate,
    zonedTimeToUtc,
} from "../../utils/time.js";
import type { Actor } from "../audit/audit.service.js";
import {
    MAX_AUTO_SKIPS,
    consultSeconds,
    isCallable,
    nextToCall,
    ordinal,
    waitingLine,
} from "./queue.rules.js";

/**
 * The live queue: what the doctor's "Next" button (and the desk) does to a session.
 *
 * Every action runs in a transaction that first locks the session row (SELECT … FOR UPDATE), so
 * two taps at the same moment are applied one after the other, never mixed. "Next" and "Skip"
 * can also carry the token the screen thinks is current; if someone else already moved the queue,
 * the action is refused with QUEUE_CHANGED instead of skipping a patient by mistake.
 *
 * Every change is written to QueueEvent (the history the ETA learns from) and announced on
 * queueEvents for the realtime layer.
 */

type Tx = Prisma.TransactionClient;
type LockedSession = QueueSession & { tz: string; doctorName: string; defaultServiceSec: number };

/** Who pressed the button: a staff member, or the system (auto-close at the owner's time). */
type QueueActor = { userId: string | null };
/** The system acting on a clinic's session (no person, no role check). */
export type SystemAccess = { clinicId: string; system: true };
const isSystem = (a: ClinicAccess | SystemAccess): a is SystemAccess => "system" in a;

const LIVE_TOKEN_STATUSES = ["BOOKED", "ARRIVED", "IN_CONSULTATION", "SKIPPED"] as const;

// ── Access and locking ───────────────────────────────────────────────────────

/** Doctors may run only their own sessions; receptionists and admins may run any at the clinic. */
const assertMaySteer = (a: ClinicAccess, session: { doctorId: string }) => {
    const deskOrAdmin = a.roles.includes("ADMIN") || a.roles.includes("RECEPTIONIST");
    if (!deskOrAdmin && session.doctorId !== a.doctorId) {
        throw errors.forbidden("You can only run your own sessions.");
    }
};

/** Run `fn` with the session row locked. Throws 404 for a session of another clinic. */
const withSession = async <T>(
    a: ClinicAccess | SystemAccess,
    sessionId: string,
    fn: (tx: Tx, s: LockedSession) => Promise<T>,
): Promise<T> =>
    prisma.$transaction(
        async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`
                SELECT id FROM "QueueSession" WHERE id = ${sessionId} AND "clinicId" = ${a.clinicId} FOR UPDATE`;
            if (!locked.length) throw errors.notFound("Session");
            const s = await tx.queueSession.findUniqueOrThrow({
                where: { id: sessionId },
                include: {
                    doctor: { select: { displayName: true, defaultServiceSec: true } },
                    clinic: { select: { timezone: true } },
                },
            });
            if (!isSystem(a)) assertMaySteer(a, s);
            const { doctor, clinic, ...session } = s;
            return fn(tx, {
                ...session,
                tz: clinic.timezone,
                doctorName: doctor.displayName,
                defaultServiceSec: doctor.defaultServiceSec,
            });
        },
        { timeout: 15_000 },
    );

const announce = (
    s: { clinicId: string; id: string },
    action: QueueChange["action"],
    tokenId?: string | null,
) =>
    queueEvents.publish({
        clinicId: s.clinicId,
        sessionId: s.id,
        action,
        tokenId: tokenId ?? null,
        at: new Date(),
    });

const event = (
    tx: Tx,
    s: { clinicId: string; id: string },
    type: Prisma.QueueEventCreateManyInput["type"],
    actor: QueueActor,
    tokenId?: string | null,
    meta?: Prisma.InputJsonValue,
) =>
    tx.queueEvent.create({
        data: {
            clinicId: s.clinicId,
            sessionId: s.id,
            tokenId: tokenId ?? null,
            type,
            actorUserId: actor.userId,
            meta,
        },
    });

const loadTokens = (tx: Tx, sessionId: string) =>
    tx.token.findMany({
        where: { sessionId, status: { in: [...LIVE_TOKEN_STATUSES] } },
        orderBy: { sortKey: "asc" },
    });

const currentOf = (tokens: Token[]) => tokens.find((t) => t.status === "IN_CONSULTATION") ?? null;

/** "Next" / "Skip" may say which patient the screen shows as current; refuse if it moved. */
const assertExpected = (current: Token | null, expected: string | null | undefined) => {
    if (expected === undefined) return;
    if ((current?.id ?? null) !== expected) throw errors.queueChanged();
};

const assertOpenable = (s: LockedSession, now: Date) => {
    if (s.status === "CLOSED") throw errors.conflict("This session is closed.");
    const today = localDate(now, s.tz);
    if (fromDbDate(s.date) !== today) {
        throw errors.conflict(
            `This session is on ${fromDbDate(s.date)}; only today's sessions can be run.`,
        );
    }
};

// ── Consultation bookkeeping ─────────────────────────────────────────────────

/** Expected consultation length right now (today's average blended with the doctor's history). */
const expectedServiceSec = async (
    tx: Tx | typeof prisma,
    s: LockedSession | (QueueSession & { defaultServiceSec: number }),
) => {
    const stats = await tx.doctorStats.findUnique({ where: { doctorId: s.doctorId } });
    return effectiveServiceSec({
        sessionAvgSec: s.avgServiceSec,
        servedCount: s.servedCount,
        doctorMedianSec: stats?.medianServiceSec ?? null,
        doctorDefaultSec: s.defaultServiceSec,
    });
};

/** Finish the patient with the doctor: COMPLETED, consultation time recorded, running average updated. */
const finishCurrent = async (
    tx: Tx,
    s: LockedSession,
    current: Token,
    actor: QueueActor,
    now: Date,
) => {
    const breaks = await tx.sessionBreak.findMany({ where: { sessionId: s.id } });
    const serviceSec = consultSeconds(current.calledAt ?? now, now, breaks);
    const expected = await expectedServiceSec(tx, s);
    const avg = updateServiceAverage(s.avgServiceSec, serviceSec, expected);

    await tx.token.update({
        where: { id: current.id },
        data: { status: "COMPLETED", completedAt: now },
    });
    await event(tx, s, "TOKEN_COMPLETED", actor, current.id, { serviceSec });
    s.avgServiceSec = avg;
    s.servedCount += 1;
};

/** Call a patient in: IN_CONSULTATION from now. */
const callIn = async (tx: Tx, s: LockedSession, token: Token, actor: Actor, now: Date) => {
    await tx.token.update({
        where: { id: token.id },
        data: { status: "IN_CONSULTATION", calledAt: now },
    });
    await event(tx, s, "TOKEN_CALLED", actor, token.id, {
        tokenNumber: token.tokenNumber,
        recall: token.status === "SKIPPED",
    });
};

const saveSession = (tx: Tx, s: LockedSession, extra: Prisma.QueueSessionUpdateInput = {}) =>
    tx.queueSession.update({
        where: { id: s.id },
        data: {
            avgServiceSec: s.avgServiceSec,
            servedCount: s.servedCount,
            version: { increment: 1 },
            ...extra,
        },
    });

/** SCHEDULED → OPEN (Start, or the first Next of the day). */
const openSession = async (tx: Tx, s: LockedSession, actor: Actor, now: Date) => {
    await tx.queueSession.update({ where: { id: s.id }, data: { status: "OPEN", startedAt: now } });
    await event(tx, s, "SESSION_OPEN", actor, null, {
        plannedStart: minutesToHHMM(s.startMinute),
        delaySec: Math.round(
            (now.getTime() - zonedTimeToUtc(fromDbDate(s.date), s.startMinute, s.tz).getTime()) /
                1000,
        ),
    });
    s.status = "OPEN";
    s.startedAt = now;
};

// ── Actions ──────────────────────────────────────────────────────────────────

export const startSession = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    now = new Date(),
) => {
    await withSession(a, sessionId, async (tx, s) => {
        assertOpenable(s, now);
        if (s.status !== "SCHEDULED")
            throw errors.conflict(`This session is already ${s.status.toLowerCase()}.`);
        await openSession(tx, s, actor, now);
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "STARTED");
    return getLiveQueue(a, sessionId, now);
};

/**
 * The doctor's "Next": finish the current patient (if any) and call the next checked-in patient.
 * Starts the session automatically if it wasn't started yet.
 */
export const callNext = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    opts: { expectedCurrentTokenId?: string | null } = {},
    now = new Date(),
) => {
    const called = await withSession(a, sessionId, async (tx, s) => {
        assertOpenable(s, now);
        if (s.status === "PAUSED") throw errors.conflict("The session is paused. Resume it first.");
        const started = s.status === "SCHEDULED";
        if (started) await openSession(tx, s, actor, now);

        const tokens = await loadTokens(tx, s.id);
        const current = currentOf(tokens);
        assertExpected(current, opts.expectedCurrentTokenId);
        if (current) await finishCurrent(tx, s, current, actor, now);

        const next = nextToCall(tokens);
        if (next) await callIn(tx, s, next, actor, now);
        await saveSession(tx, s);
        return { started, previous: current?.id ?? null, next: next?.id ?? null };
    });
    if (called.started) announce({ clinicId: a.clinicId, id: sessionId }, "STARTED");
    if (called.previous)
        announce({ clinicId: a.clinicId, id: sessionId }, "COMPLETED", called.previous);
    announce({ clinicId: a.clinicId, id: sessionId }, "CALLED", called.next);
    return getLiveQueue(a, sessionId, now);
};

/** Finish the current patient without calling anyone (e.g. before a break). */
export const completeCurrent = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    opts: { expectedCurrentTokenId?: string | null } = {},
    now = new Date(),
) => {
    const done = await withSession(a, sessionId, async (tx, s) => {
        const current = currentOf(await loadTokens(tx, s.id));
        assertExpected(current, opts.expectedCurrentTokenId);
        if (!current) throw errors.conflict("Nobody is with the doctor right now.");
        await finishCurrent(tx, s, current, actor, now);
        await saveSession(tx, s);
        return current.id;
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "COMPLETED", done);
    return getLiveQueue(a, sessionId, now);
};

/**
 * The called patient isn't there: SKIPPED and pushed back a few places, then (by default) the
 * next patient is called. After MAX_AUTO_SKIPS skips they leave the line until recalled.
 */
export const skipCurrent = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    opts: { expectedCurrentTokenId?: string | null; callNext?: boolean } = {},
    now = new Date(),
) => {
    const result = await withSession(a, sessionId, async (tx, s) => {
        assertOpenable(s, now);
        const tokens = await loadTokens(tx, s.id);
        const current = currentOf(tokens);
        assertExpected(current, opts.expectedCurrentTokenId);
        if (!current) throw errors.conflict("Nobody has been called, so there is nobody to skip.");

        const others = waitingLine(tokens.filter((t) => t.id !== current.id));
        const skipCount = current.skipCount + 1;
        const sortKey =
            skipSortKey(others.map((t) => t.sortKey)) ?? current.sortKey + QUEUE_POLICY.sortKeyStep;
        await tx.token.update({
            where: { id: current.id },
            data: { status: "SKIPPED", skippedAt: now, skipCount, sortKey, calledAt: null },
        });
        await event(tx, s, "TOKEN_SKIPPED", actor, current.id, {
            tokenNumber: current.tokenNumber,
            skipCount,
            leftTheLine: skipCount >= MAX_AUTO_SKIPS,
        });

        let next: Token | null = null;
        if (opts.callNext !== false && s.status === "OPEN") {
            next = nextToCall(others);
            if (next) await callIn(tx, s, next, actor, now);
        }
        await saveSession(tx, s);
        return { skipped: current.id, next: next?.id ?? null };
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "SKIPPED", result.skipped);
    if (result.next) announce({ clinicId: a.clinicId, id: sessionId }, "CALLED", result.next);
    return getLiveQueue(a, sessionId, now);
};

/** A skipped patient came back: front of the line (called next). */
export const recallToken = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    tokenId: string,
    now = new Date(),
) => {
    await withSession(a, sessionId, async (tx, s) => {
        assertOpenable(s, now);
        const token = await tx.token.findFirst({ where: { id: tokenId, sessionId: s.id } });
        if (!token) throw errors.notFound("Token");
        if (token.status !== "SKIPPED")
            throw errors.conflict(
                `Only skipped patients can be recalled (this one is ${token.status.toLowerCase()}).`,
            );

        const line = waitingLine(
            (await loadTokens(tx, s.id)).filter((t) => t.id !== token.id && isCallable(t)),
        );
        await tx.token.update({
            where: { id: token.id },
            data: {
                status: "ARRIVED",
                arrivedAt: token.arrivedAt ?? now,
                sortKey: urgentSortKey(line.map((t) => t.sortKey)),
            },
        });
        await event(tx, s, "TOKEN_RECALLED", actor, token.id, { tokenNumber: token.tokenNumber });
        await saveSession(tx, s);
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "RECALLED", tokenId);
    return getLiveQueue(a, sessionId, now);
};

/** Lunch / break. Patients see "back at 14:00"; the ETA clock stops. */
export const pauseSession = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    input: { reason?: string; minutes?: number; until?: string },
    now = new Date(),
) => {
    await withSession(a, sessionId, async (tx, s) => {
        assertOpenable(s, now);
        if (s.status !== "OPEN")
            throw errors.conflict(
                `Only a running session can be paused (this one is ${s.status.toLowerCase()}).`,
            );
        let plannedEndAt: Date | null = null;
        if (input.minutes) plannedEndAt = new Date(now.getTime() + input.minutes * 60_000);
        if (input.until) {
            const [h, m] = input.until.split(":").map(Number);
            plannedEndAt = zonedTimeToUtc(fromDbDate(s.date), h * 60 + m, s.tz);
            if (plannedEndAt <= now)
                throw errors.validation({ until: "That time has already passed." });
        }
        await tx.sessionBreak.create({
            data: {
                clinicId: s.clinicId,
                sessionId: s.id,
                startedAt: now,
                plannedEndAt,
                reason: input.reason ?? null,
            },
        });
        await tx.queueSession.update({
            where: { id: s.id },
            data: { status: "PAUSED", version: { increment: 1 } },
        });
        await event(tx, s, "SESSION_PAUSE", actor, null, {
            reason: input.reason ?? null,
            until: plannedEndAt?.toISOString() ?? null,
        });
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "PAUSED");
    return getLiveQueue(a, sessionId, now);
};

export const resumeSession = async (
    a: ClinicAccess,
    actor: Actor,
    sessionId: string,
    now = new Date(),
) => {
    await withSession(a, sessionId, async (tx, s) => {
        if (s.status !== "PAUSED") throw errors.conflict("The session isn't paused.");
        await tx.sessionBreak.updateMany({
            where: { sessionId: s.id, endedAt: null },
            data: { endedAt: now },
        });
        await tx.queueSession.update({
            where: { id: s.id },
            data: { status: "OPEN", version: { increment: 1 } },
        });
        await event(tx, s, "SESSION_RESUME", actor);
    });
    announce({ clinicId: a.clinicId, id: sessionId }, "RESUMED");
    return getLiveQueue(a, sessionId, now);
};

/**
 * End of the shift. The patient with the doctor is completed; skipped patients and those who
 * never arrived become NO_SHOW; patients who were here but not seen are cancelled (the desk
 * can rebook them). Then the doctor's statistics and the day's summary are refreshed.
 */
export const closeSession = async (
    a: ClinicAccess | SystemAccess,
    actor: QueueActor,
    sessionId: string,
    now = new Date(),
) => {
    const summary = await withSession(a, sessionId, async (tx, s) => {
        if (s.status === "CLOSED") throw errors.conflict("This session is already closed.");
        const tokens = await loadTokens(tx, s.id);
        const current = currentOf(tokens);
        if (current) await finishCurrent(tx, s, current, actor, now);

        const noShow = tokens
            .filter((t) => t.status === "SKIPPED" || t.status === "BOOKED")
            .map((t) => t.id);
        const notSeen = tokens.filter((t) => t.status === "ARRIVED").map((t) => t.id);
        if (noShow.length)
            await tx.token.updateMany({
                where: { id: { in: noShow } },
                data: { status: "NO_SHOW" },
            });
        if (notSeen.length) {
            await tx.token.updateMany({
                where: { id: { in: notSeen } },
                data: {
                    status: "CANCELLED",
                    cancelledAt: now,
                    cancelReason: "Session closed before their turn",
                },
            });
        }
        await tx.sessionBreak.updateMany({
            where: { sessionId: s.id, endedAt: null },
            data: { endedAt: now },
        });
        await saveSession(tx, s, { status: "CLOSED", closedAt: now });
        const counts = {
            completed: current ? 1 : 0,
            noShow: noShow.length,
            notSeen: notSeen.length,
            /** true = closed automatically at the owner's auto-close time */
            auto: isSystem(a),
        };
        await event(tx, s, "SESSION_CLOSE", actor, null, counts);
        return { doctorId: s.doctorId, clinicId: s.clinicId, date: fromDbDate(s.date) };
    });
    await refreshDoctorStats(summary.doctorId, summary.clinicId, now);
    await refreshDailySummary(summary.doctorId, summary.clinicId, summary.date);
    announce({ clinicId: a.clinicId, id: sessionId }, "CLOSED");
    return staffQueueView(a.clinicId, sessionId, now);
};

/** Close a session the doctor forgot to close (owner's auto-close time). No-op if already closed. */
export const autoCloseSession = async (clinicId: string, sessionId: string, now = new Date()) => {
    try {
        await closeSession({ clinicId, system: true }, { userId: null }, sessionId, now);
        return true;
    } catch (e) {
        if (e instanceof AppError && e.status === 409) return false; // closed meanwhile
        throw e;
    }
};

// ── Learning: doctor statistics and the daily summary ────────────────────────

/** Recompute the doctor's typical consultation time, no-show rate and start delay (last 30 days). */
export const refreshDoctorStats = async (doctorId: string, clinicId: string, now = new Date()) => {
    const since = new Date(now.getTime() - 30 * 86_400_000);
    const [completedEvents, openEvents, called, noShows] = await Promise.all([
        prisma.queueEvent.findMany({
            where: { type: "TOKEN_COMPLETED", at: { gte: since }, session: { doctorId } },
            select: { meta: true },
        }),
        prisma.queueEvent.findMany({
            where: { type: "SESSION_OPEN", at: { gte: since }, session: { doctorId } },
            select: { meta: true },
        }),
        prisma.token.count({
            where: {
                session: { doctorId, date: { gte: toDbDate(since.toISOString().slice(0, 10)) } },
                status: { in: ["COMPLETED", "NO_SHOW"] },
            },
        }),
        prisma.token.count({
            where: {
                session: { doctorId, date: { gte: toDbDate(since.toISOString().slice(0, 10)) } },
                status: "NO_SHOW",
            },
        }),
    ]);
    const num = (m: Prisma.JsonValue, k: string) =>
        m &&
        typeof m === "object" &&
        !Array.isArray(m) &&
        typeof (m as Record<string, unknown>)[k] === "number"
            ? (m as Record<string, number>)[k]
            : null;
    const stats = computeDoctorStats({
        serviceSamplesSec: completedEvents
            .map((e) => num(e.meta, "serviceSec"))
            .filter((x): x is number => x !== null),
        called,
        noShows,
        startDelaysSec: openEvents
            .map((e) => num(e.meta, "delaySec"))
            .filter((x): x is number => x !== null),
    });
    if (stats.medianServiceSec === null) return;
    const data = {
        clinicId,
        medianServiceSec: stats.medianServiceSec,
        p75ServiceSec: stats.p75ServiceSec ?? stats.medianServiceSec,
        noShowRate: stats.noShowRate,
        avgStartDelaySec: stats.avgStartDelaySec,
        sampleSize: stats.sampleSize,
    };
    await prisma.doctorStats.upsert({
        where: { doctorId },
        create: { doctorId, ...data },
        update: data,
    });
};

/** The day's numbers for one doctor (the owner's dashboard reads these). */
export const refreshDailySummary = async (doctorId: string, clinicId: string, date: string) => {
    const tokens = await prisma.token.findMany({
        where: { session: { doctorId, date: toDbDate(date) } },
        select: {
            status: true,
            source: true,
            arrivedAt: true,
            calledAt: true,
            completedAt: true,
            payments: { select: { status: true, amountPaise: true, refundedPaise: true } },
        },
    });
    const completed = tokens.filter((t) => t.status === "COMPLETED");
    const avg = (xs: number[]) =>
        xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
    const revenue = tokens
        .flatMap((t) => t.payments)
        .filter((p) => p.status === "PAID" || p.status === "PARTIALLY_REFUNDED")
        .reduce((sum, p) => sum + BigInt(p.amountPaise - p.refundedPaise), 0n);
    const data = {
        clinicId,
        tokensIssued: tokens.length,
        tokensCompleted: completed.length,
        noShows: tokens.filter((t) => t.status === "NO_SHOW").length,
        cancellations: tokens.filter((t) => t.status === "CANCELLED").length,
        onlineTokens: tokens.filter((t) => t.source === "ONLINE").length,
        walkInTokens: tokens.filter((t) => t.source !== "ONLINE").length,
        revenuePaise: revenue,
        avgWaitSec: avg(
            completed
                .filter((t) => t.arrivedAt && t.calledAt)
                .map((t) => (t.calledAt!.getTime() - t.arrivedAt!.getTime()) / 1000),
        ),
        avgServiceSec: avg(
            completed
                .filter((t) => t.calledAt && t.completedAt)
                .map((t) => (t.completedAt!.getTime() - t.calledAt!.getTime()) / 1000),
        ),
    };
    await prisma.dailyDoctorStats.upsert({
        where: { doctorId_date: { doctorId, date: toDbDate(date) } },
        create: { doctorId, date: toDbDate(date), ...data },
        update: data,
    });
};

// ── Reading the queue (with ETAs) ────────────────────────────────────────────

type SessionForView = QueueSession & {
    doctor: { displayName: string; defaultServiceSec: number };
    clinic: { name: string; timezone: string };
    breaks: {
        startedAt: Date;
        plannedEndAt: Date | null;
        endedAt: Date | null;
        reason: string | null;
    }[];
};

const loadSessionForView = (where: Prisma.QueueSessionWhereInput) =>
    prisma.queueSession.findFirst({
        where,
        include: {
            doctor: { select: { displayName: true, defaultServiceSec: true } },
            clinic: { select: { name: true, timezone: true } },
            breaks: { orderBy: { startedAt: "asc" } },
        },
    });

/**
 * The waiting line with each patient's estimated time. Position counts everyone still in line
 * ahead of them (including booked patients not yet at the clinic, who usually turn up).
 */
const buildQueue = async (s: SessionForView, now: Date) => {
    const tokens = await prisma.token.findMany({
        where: { sessionId: s.id },
        orderBy: { sortKey: "asc" },
        include: { patient: { select: { name: true } } },
    });
    const stats = await prisma.doctorStats.findUnique({ where: { doctorId: s.doctorId } });
    const serviceSec = effectiveServiceSec({
        sessionAvgSec: s.avgServiceSec,
        servedCount: s.servedCount,
        doctorMedianSec: stats?.medianServiceSec ?? null,
        doctorDefaultSec: s.doctor.defaultServiceSec,
    });
    const current = tokens.find((t) => t.status === "IN_CONSULTATION") ?? null;
    const activeBreak = s.status === "PAUSED" ? (s.breaks.find((b) => !b.endedAt) ?? null) : null;
    const line = waitingLine(tokens);
    const date = fromDbDate(s.date);

    const etaFor = (ahead: number) =>
        estimateEta({
            now,
            patientsAhead: ahead,
            serviceSec,
            noShowRate: stats?.noShowRate ?? 0,
            session: {
                status: s.status,
                plannedStartAt: zonedTimeToUtc(date, s.startMinute, s.clinic.timezone),
                expectedStartDelaySec: stats?.avgStartDelaySec ?? 0,
            },
            current: current?.calledAt ? { calledAt: current.calledAt } : null,
            activeBreak: activeBreak ? { plannedEndAt: activeBreak.plannedEndAt } : null,
        });

    return { tokens, current, line, serviceSec, activeBreak, etaFor };
};

const sessionSummary = (
    s: SessionForView,
    serviceSec: number,
    activeBreak: SessionForView["breaks"][number] | null,
) => ({
    id: s.id,
    date: fromDbDate(s.date),
    start: minutesToHHMM(s.startMinute),
    end: minutesToHHMM(s.endMinute),
    status: s.status,
    doctor: { id: s.doctorId, displayName: s.doctor.displayName },
    startedAt: s.startedAt,
    closedAt: s.closedAt,
    servedCount: s.servedCount,
    /** What estimates use right now (today's average blended with the doctor's history). */
    avgConsultMinutes: Math.round((serviceSec / 60) * 10) / 10,
    onBreak: activeBreak
        ? {
              since: activeBreak.startedAt,
              until: activeBreak.plannedEndAt,
              reason: activeBreak.reason,
          }
        : null,
    version: s.version,
});

const etaView = (eta: ReturnType<typeof estimateEta>) =>
    eta && {
        state: eta.state,
        expectedAt: eta.expectedAt,
        earliestAt: eta.earliestAt,
        latestAt: eta.latestAt,
        arriveBy: eta.arriveBy,
        waitMinutes: eta.waitMin,
    };

/** The staff view: who is in, the whole line with ETAs, skipped and finished patients. */
export const getLiveQueue = (a: ClinicAccess, sessionId: string, now = new Date()) =>
    staffQueueView(a.clinicId, sessionId, now);

/** The staff view of one session (used by the API and by live updates). */
export const staffQueueView = async (clinicId: string, sessionId: string, now = new Date()) => {
    const s = await loadSessionForView({ id: sessionId, clinicId });
    if (!s) throw errors.notFound("Session");
    const { tokens, current, line, serviceSec, activeBreak, etaFor } = await buildQueue(s, now);
    const brief = (t: (typeof tokens)[number]) => ({
        id: t.id,
        tokenNumber: t.tokenNumber,
        status: t.status,
        priority: t.priority,
        patientName: t.patient.name,
        skipCount: t.skipCount,
    });
    return {
        session: sessionSummary(s, serviceSec, activeBreak),
        current: current ? { ...brief(current), calledAt: current.calledAt } : null,
        waiting: line.map((t, i) => ({
            ...brief(t),
            position: i + 1,
            /** false = booked online but not checked in at the desk yet (won't be called) */
            atClinic: t.status !== "BOOKED",
            eta: etaView(etaFor(i)),
        })),
        /** Skipped twice: out of the line until the desk recalls them. */
        leftTheLine: tokens.filter((t) => t.status === "SKIPPED" && !isCallable(t)).map(brief),
        done: {
            completed: tokens.filter((t) => t.status === "COMPLETED").length,
            noShow: tokens.filter((t) => t.status === "NO_SHOW").length,
            cancelled: tokens.filter((t) => t.status === "CANCELLED").length,
        },
    };
};

// ── What patients see (no other patient's details) ───────────────────────────

/**
 * What each patient sees, for several tokens of ONE session: the queue (and ETAs) is worked out
 * once and shared, so a change pushed to 100 waiting phones costs one calculation, not 100.
 */
export const patientViewsForSession = async (
    sessionId: string,
    tokenIds: string[],
    now = new Date(),
) => {
    const views = new Map<string, Awaited<ReturnType<typeof buildPatientView>>>();
    const s = await loadSessionForView({ id: sessionId });
    if (!s || tokenIds.length === 0) return views;
    const q = await buildQueue(s, now);
    for (const id of tokenIds) {
        const token = q.tokens.find((t) => t.id === id);
        if (token) views.set(id, buildPatientView(s, q, token));
    }
    return views;
};

const buildPatientView = (
    s: SessionForView,
    q: Awaited<ReturnType<typeof buildQueue>>,
    token: { id: string; tokenNumber: number; status: Token["status"] },
) => {
    const { current, line, serviceSec, activeBreak, etaFor } = q;
    const index = line.findIndex((t) => t.id === token.id);
    const inLine = index >= 0;
    return {
        clinic: { name: s.clinic.name },
        session: {
            date: fromDbDate(s.date),
            start: minutesToHHMM(s.startMinute),
            end: minutesToHHMM(s.endMinute),
            status: s.status,
            doctor: s.doctor.displayName,
            onBreak: activeBreak
                ? { until: activeBreak.plannedEndAt, reason: activeBreak.reason }
                : null,
            avgConsultMinutes: Math.round((serviceSec / 60) * 10) / 10,
        },
        token: { tokenNumber: token.tokenNumber, status: token.status },
        nowServing: current?.tokenNumber ?? null,
        /** 0 = you are with the doctor; 1 = you are next; … (null when no longer in line) */
        patientsAhead: token.status === "IN_CONSULTATION" ? 0 : inLine ? index : null,
        message:
            token.status === "IN_CONSULTATION"
                ? "It's your turn. Please go in."
                : inLine
                  ? index === 0
                      ? "You are next."
                      : `You are ${ordinal(index + 1)} in line.`
                  : token.status === "SKIPPED"
                    ? "You were called but weren't here. Please see the reception desk."
                    : `Your token is ${token.status.toLowerCase().replace("_", " ")}.`,
        eta: inLine ? etaView(etaFor(index)) : null,
    };
};

const patientView = async (tokenId: string, now: Date) => {
    const token = await prisma.token.findUniqueOrThrow({
        where: { id: tokenId },
        select: { sessionId: true },
    });
    const view = (await patientViewsForSession(token.sessionId, [tokenId], now)).get(tokenId);
    if (!view) throw errors.notFound("Token");
    return view;
};

/** A logged-in patient's own token (any of their family members). */
export const liveForPatient = async (accountId: string, tokenId: string, now = new Date()) => {
    const owned = await prisma.token.findFirst({
        where: { id: tokenId, patient: { accountId } },
        select: { id: true },
    });
    if (!owned) throw errors.notFound("Token");
    return patientView(tokenId, now);
};

/** The tracking link (/track/CODE): only if the clinic's owner allows public tracking. */
export const liveByCode = async (code: string, now = new Date()) => {
    const token = await prisma.token.findUnique({
        where: { publicCode: code },
        select: { id: true, clinic: { select: { publicTrackingEnabled: true, isActive: true } } },
    });
    if (!token || !token.clinic.isActive) throw errors.notFound("Token");
    if (!token.clinic.publicTrackingEnabled) {
        throw new AppError(
            403,
            "FORBIDDEN",
            "This clinic shows the live queue only in the app. Log in with your mobile number to see your token.",
            {
                loginRequired: true,
            },
        );
    }
    return patientView(token.id, now);
};
