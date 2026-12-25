import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import type { OrganizationAccess } from "../../middleware/organizationAccess.js";
import { errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import {
    type LocalDate,
    addDays,
    localDate,
    minutesToHHMM,
    toDbDate,
    zonedTimeToUtc,
} from "../../utils/time.js";
import { historyWindow } from "../bookings/history.js";
import { FEATURES } from "../entitlements/entitlements.rules.js";
import { assertFeature } from "../entitlements/entitlements.service.js";
import { dayBoard } from "../sessions/sessions.service.js";
import {
    type DateRange,
    csvRow,
    fillSeries,
    minutes,
    percent,
    percentChange,
    previousRange,
    resolveRange,
} from "./reports.rules.js";

/**
 * Reports for the clinic owner, reception and doctors. Everything is calculated live from the
 * stored tokens and payments (nothing is deleted), so today's numbers are always current.
 *
 *   - A token counts on the day of its session ("patients on 26 Dec").
 *   - Revenue = money actually received (PAID, minus refunds), on the day of the token's session.
 *     The reception "collected today" figure instead uses the moment the money was taken.
 *   - Cancelled tokens are not "tokens issued"; they are counted separately.
 *   - Every range is clipped to the owner's history window (Clinic.dashboardHistoryDays).
 */

const RECEIVED = Prisma.sql`p.status IN ('PAID', 'PARTIALLY_REFUNDED')`;
const NET = Prisma.sql`(p."amountPaise" - p."refundedPaise")`;

const money = (paise: number) => ({ paise, formatted: formatINR(paise) });
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const nullableNum = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const rangeOrError = (
    q: { from?: LocalDate; to?: LocalDate },
    w: Parameters<typeof resolveRange>[1],
) => {
    try {
        return resolveRange(q, w);
    } catch (e) {
        throw errors.validation({ from: (e as Error).message });
    }
};

// ── The numbers for a set of clinics and a range ─────────────────────────────

type DayRow = {
    tokens: number;
    completed: number;
    noShow: number;
    cancelled: number;
    online: number;
    walkIn: number;
    patients: number;
    revenuePaise: number;
};
const ZERO_DAY: DayRow = {
    tokens: 0,
    completed: 0,
    noShow: 0,
    cancelled: 0,
    online: 0,
    walkIn: 0,
    patients: 0,
    revenuePaise: 0,
};

const inRange = (r: { from: LocalDate; to: LocalDate }) =>
    Prisma.sql`s."date" BETWEEN ${toDbDate(r.from)}::date AND ${toDbDate(r.to)}::date`;

const tokensPerDay = async (clinicIds: string[], r: { from: LocalDate; to: LocalDate }) => {
    const rows = await prisma.$queryRaw<
        {
            d: string;
            tokens: number;
            completed: number;
            no_show: number;
            cancelled: number;
            online: number;
            patients: number;
        }[]
    >`
        SELECT s."date"::text AS d,
            COUNT(*) FILTER (WHERE t.status <> 'CANCELLED')::int AS tokens,
            COUNT(*) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
            COUNT(*) FILTER (WHERE t.status = 'NO_SHOW')::int AS no_show,
            COUNT(*) FILTER (WHERE t.status = 'CANCELLED')::int AS cancelled,
            COUNT(*) FILTER (WHERE t.status <> 'CANCELLED' AND t.source = 'ONLINE')::int AS online,
            COUNT(DISTINCT t."patientId") FILTER (WHERE t.status <> 'CANCELLED')::int AS patients
        FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
        WHERE t."clinicId" = ANY(${clinicIds}) AND ${inRange(r)}
        GROUP BY s."date"`;
    return rows;
};

const revenuePerDayAndMethod = (clinicIds: string[], r: { from: LocalDate; to: LocalDate }) =>
    prisma.$queryRaw<{ d: string; method: string; paise: bigint; payments: number }[]>`
        SELECT s."date"::text AS d, p.method::text AS method, SUM(${NET})::bigint AS paise, COUNT(*)::int AS payments
        FROM "Payment" p JOIN "Token" t ON t.id = p."tokenId" JOIN "QueueSession" s ON s.id = t."sessionId"
        WHERE p."clinicId" = ANY(${clinicIds}) AND ${RECEIVED} AND ${inRange(r)}
        GROUP BY 1, 2`;

/** Patients whose first-ever visit (at these clinics) falls in the range. */
const newPatients = async (clinicIds: string[], r: { from: LocalDate; to: LocalDate }) => {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
        WITH firsts AS (
            SELECT t."patientId", MIN(s."date") AS first
            FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
            WHERE t."clinicId" = ANY(${clinicIds}) AND t.status <> 'CANCELLED'
            GROUP BY t."patientId")
        SELECT COUNT(*)::int AS n FROM firsts
        WHERE first BETWEEN ${toDbDate(r.from)}::date AND ${toDbDate(r.to)}::date`;
    return n(row?.n);
};

const distinctPatients = async (clinicIds: string[], r: { from: LocalDate; to: LocalDate }) => {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(DISTINCT t."patientId")::int AS n
        FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
        WHERE t."clinicId" = ANY(${clinicIds}) AND t.status <> 'CANCELLED' AND ${inRange(r)}`;
    return n(row?.n);
};

/** Waiting time (arrived → called) and consultation time (called → done), in seconds. */
const timings = async (clinicIds: string[], r: { from: LocalDate; to: LocalDate }) => {
    const [row] = await prisma.$queryRaw<{ wait: number | null; consult: number | null }[]>`
        SELECT
            AVG(EXTRACT(EPOCH FROM (t."calledAt" - t."arrivedAt")))
                FILTER (WHERE t."calledAt" IS NOT NULL AND t."arrivedAt" IS NOT NULL AND t."calledAt" >= t."arrivedAt") AS wait,
            AVG(EXTRACT(EPOCH FROM (t."completedAt" - t."calledAt")))
                FILTER (WHERE t.status = 'COMPLETED' AND t."calledAt" IS NOT NULL AND t."completedAt" IS NOT NULL) AS consult
        FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
        WHERE t."clinicId" = ANY(${clinicIds}) AND ${inRange(r)}`;
    return { waitSec: nullableNum(row?.wait), consultSec: nullableNum(row?.consult) };
};

/** Totals, the day-by-day series and the split by payment method / booking source. */
const summarize = async (clinicIds: string[], r: DateRange) => {
    const [days, revenue, newCount, patients, time] = await Promise.all([
        tokensPerDay(clinicIds, r),
        revenuePerDayAndMethod(clinicIds, r),
        newPatients(clinicIds, r),
        distinctPatients(clinicIds, r),
        timings(clinicIds, r),
    ]);
    const byDate = new Map<LocalDate, DayRow>();
    for (const d of days) {
        byDate.set(d.d, {
            ...ZERO_DAY,
            tokens: d.tokens,
            completed: d.completed,
            noShow: d.no_show,
            cancelled: d.cancelled,
            online: d.online,
            walkIn: d.tokens - d.online,
            patients: d.patients,
        });
    }
    const byMethod = new Map<string, { paise: number; payments: number }>();
    for (const row of revenue) {
        const day = byDate.get(row.d) ?? { ...ZERO_DAY };
        day.revenuePaise += Number(row.paise);
        byDate.set(row.d, day);
        const m = byMethod.get(row.method) ?? { paise: 0, payments: 0 };
        m.paise += Number(row.paise);
        m.payments += row.payments;
        byMethod.set(row.method, m);
    }
    const series = fillSeries(r, byDate, ZERO_DAY);
    const sum = (k: keyof DayRow) => series.reduce((a, d) => a + d[k], 0);
    const tokens = sum("tokens");
    const revenuePaise = sum("revenuePaise");
    const closedOut = sum("completed") + sum("noShow");

    return {
        totals: {
            tokens,
            completed: sum("completed"),
            noShow: sum("noShow"),
            cancelled: sum("cancelled"),
            patients,
            newPatients: newCount,
            returningPatients: Math.max(0, patients - newCount),
            revenue: money(revenuePaise),
            avgRevenuePerDay: money(Math.round(revenuePaise / r.days)),
            avgTokensPerDay: Math.round((tokens / r.days) * 10) / 10,
            /** Of patients who were due (seen or no-show), how many didn't come. */
            noShowRate: percent(sum("noShow"), closedOut),
            avgWaitMinutes: minutes(time.waitSec),
            avgConsultMinutes: minutes(time.consultSec),
        },
        bySource: {
            online: sum("online"),
            walkIn: sum("walkIn"),
            onlineShare: percent(sum("online"), tokens),
        },
        byPaymentMethod: [...byMethod.entries()]
            .map(([method, m]) => ({
                method,
                ...money(m.paise),
                payments: m.payments,
                share: percent(m.paise, revenuePaise),
            }))
            .sort((a, b) => b.paise - a.paise),
        daily: series.map((d) => ({ ...d, revenue: formatINR(d.revenuePaise) })),
    };
};

const comparison = (
    now: Awaited<ReturnType<typeof summarize>>["totals"],
    before: Awaited<ReturnType<typeof summarize>>["totals"] | null,
) => ({
    tokens: percentChange(now.tokens, before?.tokens),
    patients: percentChange(now.patients, before?.patients),
    newPatients: percentChange(now.newPatients, before?.newPatients),
    revenue: percentChange(now.revenue.paise, before?.revenue.paise),
});

/** Each doctor's numbers for the range. */
const perDoctor = async (clinicIds: string[], r: DateRange) => {
    const [rows, revenue] = await Promise.all([
        prisma.$queryRaw<
            {
                doctor_id: string;
                tokens: number;
                completed: number;
                no_show: number;
                wait: number | null;
                consult: number | null;
            }[]
        >`
            SELECT s."doctorId" AS doctor_id,
                COUNT(*) FILTER (WHERE t.status <> 'CANCELLED')::int AS tokens,
                COUNT(*) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
                COUNT(*) FILTER (WHERE t.status = 'NO_SHOW')::int AS no_show,
                AVG(EXTRACT(EPOCH FROM (t."calledAt" - t."arrivedAt")))
                    FILTER (WHERE t."calledAt" IS NOT NULL AND t."arrivedAt" IS NOT NULL AND t."calledAt" >= t."arrivedAt") AS wait,
                AVG(EXTRACT(EPOCH FROM (t."completedAt" - t."calledAt")))
                    FILTER (WHERE t.status = 'COMPLETED' AND t."calledAt" IS NOT NULL AND t."completedAt" IS NOT NULL) AS consult
            FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
            WHERE t."clinicId" = ANY(${clinicIds}) AND ${inRange(r)}
            GROUP BY s."doctorId"`,
        prisma.$queryRaw<{ doctor_id: string; paise: bigint }[]>`
            SELECT s."doctorId" AS doctor_id, SUM(${NET})::bigint AS paise
            FROM "Payment" p JOIN "Token" t ON t.id = p."tokenId" JOIN "QueueSession" s ON s.id = t."sessionId"
            WHERE p."clinicId" = ANY(${clinicIds}) AND ${RECEIVED} AND ${inRange(r)}
            GROUP BY 1`,
    ]);
    const doctors = await prisma.doctor.findMany({
        where: { id: { in: rows.map((x) => x.doctor_id) } },
        select: { id: true, displayName: true, specialty: true, clinicId: true },
    });
    const rev = new Map(revenue.map((x) => [x.doctor_id, Number(x.paise)]));
    return rows
        .map((x) => {
            const d = doctors.find((y) => y.id === x.doctor_id);
            return {
                doctor: {
                    id: x.doctor_id,
                    displayName: d?.displayName ?? "",
                    specialty: d?.specialty ?? null,
                    clinicId: d?.clinicId ?? null,
                },
                tokens: x.tokens,
                completed: x.completed,
                noShow: x.no_show,
                noShowRate: percent(x.no_show, x.completed + x.no_show),
                revenue: money(rev.get(x.doctor_id) ?? 0),
                avgWaitMinutes: minutes(nullableNum(x.wait)),
                avgConsultMinutes: minutes(nullableNum(x.consult)),
            };
        })
        .sort((a, b) => b.tokens - a.tokens);
};

// ── Owner / clinic admin: one clinic ─────────────────────────────────────────

export const clinicSummary = async (a: ClinicAccess, q: { from?: LocalDate; to?: LocalDate }) => {
    const w = await historyWindow(a.clinicId);
    const range = rangeOrError(q, w);
    const prev = previousRange(range, w.earliest);
    const [now, before, doctors] = await Promise.all([
        summarize([a.clinicId], range),
        prev ? summarize([a.clinicId], prev) : Promise.resolve(null),
        perDoctor([a.clinicId], range),
    ]);
    return {
        clinic: { id: a.clinicId, name: a.clinicName },
        range,
        ...now,
        /** % change against the same number of days just before (null = nothing to compare). */
        vsPreviousPeriod: prev
            ? { range: prev, change: comparison(now.totals, before!.totals) }
            : null,
        doctors,
    };
};

// ── Owner: every clinic of the organization ──────────────────────────────────

export const organizationSummary = async (
    o: OrganizationAccess,
    q: { from?: LocalDate; to?: LocalDate },
) => {
    const clinics = await prisma.clinic.findMany({
        where: { organizationId: o.organizationId, isActive: true },
        select: { id: true, name: true },
        orderBy: { createdAt: "asc" },
    });
    // Each clinic follows its own history window; the combined figures add them up.
    const perClinic = await Promise.all(
        clinics.map(async (c) => {
            const w = await historyWindow(c.id);
            const range = rangeOrError(q, w);
            return { clinic: c, range, ...(await summarize([c.id], range)) };
        }),
    );
    const byDate = new Map<LocalDate, DayRow & { revenue?: string }>();
    for (const c of perClinic) {
        for (const d of c.daily) {
            const row = byDate.get(d.date) ?? { ...ZERO_DAY };
            for (const k of Object.keys(ZERO_DAY) as (keyof DayRow)[]) row[k] += d[k];
            byDate.set(d.date, row);
        }
    }
    const daily = [...byDate.entries()]
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([date, d]) => ({ date, ...d, revenue: formatINR(d.revenuePaise) }));
    const total = (pick: (c: (typeof perClinic)[number]) => number) =>
        perClinic.reduce((s, c) => s + pick(c), 0);
    const revenuePaise = total((c) => c.totals.revenue.paise);

    return {
        organization: { id: o.organizationId, name: o.organizationName },
        totals: {
            clinics: clinics.length,
            tokens: total((c) => c.totals.tokens),
            completed: total((c) => c.totals.completed),
            noShow: total((c) => c.totals.noShow),
            cancelled: total((c) => c.totals.cancelled),
            /** A patient visiting two of your clinics counts at each one. */
            patients: total((c) => c.totals.patients),
            newPatients: total((c) => c.totals.newPatients),
            revenue: money(revenuePaise),
        },
        clinics: perClinic.map((c) => ({
            clinic: c.clinic,
            range: c.range,
            tokens: c.totals.tokens,
            patients: c.totals.patients,
            newPatients: c.totals.newPatients,
            completed: c.totals.completed,
            noShowRate: c.totals.noShowRate,
            revenue: c.totals.revenue,
            share: percent(c.totals.revenue.paise, revenuePaise),
        })),
        daily,
    };
};

// ── Reception: today at the desk ─────────────────────────────────────────────

/**
 * Today's desk: how many are waiting / done, money taken today by method (to match the cash
 * drawer), and tokens still unpaid.
 */
export const receptionToday = async (a: ClinicAccess, userId: string, now = new Date()) => {
    const clinic = await prisma.clinic.findUniqueOrThrow({
        where: { id: a.clinicId },
        select: { id: true, timezone: true, defaultMaxTokensPerSession: true },
    });
    const today = localDate(now, clinic.timezone);
    const dayStart = zonedTimeToUtc(today, 0, clinic.timezone);
    const dayEnd = zonedTimeToUtc(addDays(today, 1), 0, clinic.timezone);

    const [statusRows, collections, unpaid, board] = await Promise.all([
        prisma.token.groupBy({
            by: ["status"],
            where: { clinicId: a.clinicId, session: { date: toDbDate(today) } },
            _count: { _all: true },
        }),
        prisma.$queryRaw<{ method: string; paise: bigint; payments: number; mine: bigint }[]>`
            SELECT p.method::text AS method, SUM(${NET})::bigint AS paise, COUNT(*)::int AS payments,
                SUM(${NET}) FILTER (WHERE p."collectedByUserId" = ${userId})::bigint AS mine
            FROM "Payment" p
            WHERE p."clinicId" = ${a.clinicId} AND ${RECEIVED} AND p."paidAt" >= ${dayStart} AND p."paidAt" < ${dayEnd}
            GROUP BY 1`,
        prisma.$queryRaw<
            {
                id: string;
                token_number: number;
                status: string;
                fee: number;
                paid: bigint;
                patient: string;
                doctor: string;
                start_minute: number;
            }[]
        >`
            SELECT t.id, t."tokenNumber" AS token_number, t.status::text AS status, t."feePaise" AS fee,
                COALESCE(SUM(${NET}) FILTER (WHERE ${RECEIVED}), 0)::bigint AS paid,
                pt.name AS patient, d."displayName" AS doctor, s."startMinute" AS start_minute
            FROM "Token" t
            JOIN "QueueSession" s ON s.id = t."sessionId"
            JOIN "Patient" pt ON pt.id = t."patientId"
            JOIN "Doctor" d ON d.id = s."doctorId"
            LEFT JOIN "Payment" p ON p."tokenId" = t.id
            WHERE t."clinicId" = ${a.clinicId} AND s."date" = ${toDbDate(today)}::date
                AND t.status NOT IN ('CANCELLED', 'NO_SHOW') AND t."feePaise" > 0
            GROUP BY t.id, pt.name, d."displayName", s."startMinute"
            HAVING COALESCE(SUM(${NET}) FILTER (WHERE ${RECEIVED}), 0) < t."feePaise"
            ORDER BY s."startMinute", t."sortKey"`,
        dayBoard(clinic, today, undefined, now),
    ]);

    const count = (s: string) => statusRows.find((r) => r.status === s)?._count._all ?? 0;
    const collected = collections.reduce((s, c) => s + Number(c.paise), 0);
    const mine = collections.reduce((s, c) => s + Number(c.mine ?? 0), 0);
    const unpaidRows = unpaid.map((t) => ({
        tokenId: t.id,
        tokenNumber: t.token_number,
        status: t.status,
        patientName: t.patient,
        doctor: t.doctor,
        session: minutesToHHMM(t.start_minute),
        fee: money(t.fee),
        due: money(t.fee - Number(t.paid)),
    }));

    return {
        date: today,
        tokens: {
            total: statusRows
                .filter((r) => r.status !== "CANCELLED")
                .reduce((s, r) => s + r._count._all, 0),
            /** booked online, not at the clinic yet */
            notArrived: count("BOOKED"),
            waiting: count("ARRIVED"),
            withDoctor: count("IN_CONSULTATION"),
            skipped: count("SKIPPED"),
            completed: count("COMPLETED"),
            noShow: count("NO_SHOW"),
            cancelled: count("CANCELLED"),
        },
        collectedToday: {
            total: money(collected),
            /** what you took yourself (for handing over the cash drawer) */
            byYou: money(mine),
            byMethod: collections
                .map((c) => ({ method: c.method, ...money(Number(c.paise)), payments: c.payments }))
                .sort((x, y) => y.paise - x.paise),
        },
        unpaid: {
            count: unpaidRows.length,
            total: money(unpaidRows.reduce((s, t) => s + t.due.paise, 0)),
            tokens: unpaidRows,
        },
        sessions: board.doctors.flatMap((d) =>
            d.sessions.map((s) => ({
                doctor: d.doctor,
                sessionId: s.sessionId,
                start: s.start,
                end: s.end,
                status: s.status,
                phase: s.phase,
                tokensBooked: s.tokensBooked,
                maxTokens: s.maxTokens,
                remaining: s.remaining,
            })),
        ),
    };
};

// ── Doctor: my day ───────────────────────────────────────────────────────────

/** A doctor's own day: their sessions, done / waiting, consultation times, and the last 7 days. */
export const doctorDay = async (a: ClinicAccess, q: { date?: LocalDate }, now = new Date()) => {
    if (!a.doctorId)
        throw errors.forbidden("This is for doctors: you have no doctor profile at this clinic.");
    const w = await historyWindow(a.clinicId, now);
    const date = q.date ?? w.today;
    const range = rangeOrError({ from: date, to: date }, w);
    const weekRange = rangeOrError({ from: addDays(range.to, -6), to: range.to }, w);
    const doctorId = a.doctorId;

    const [sessions, week, time, stats] = await Promise.all([
        prisma.queueSession.findMany({
            where: { doctorId, date: toDbDate(range.to) },
            orderBy: { startMinute: "asc" },
            include: {
                tokens: {
                    select: { status: true, calledAt: true, completedAt: true, arrivedAt: true },
                },
            },
        }),
        prisma.$queryRaw<{ d: string; tokens: number; completed: number; no_show: number }[]>`
            SELECT s."date"::text AS d,
                COUNT(*) FILTER (WHERE t.status <> 'CANCELLED')::int AS tokens,
                COUNT(*) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
                COUNT(*) FILTER (WHERE t.status = 'NO_SHOW')::int AS no_show
            FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
            WHERE s."doctorId" = ${doctorId} AND ${inRange(weekRange)}
            GROUP BY s."date"`,
        prisma.$queryRaw<{ consult: number | null; wait: number | null }[]>`
            SELECT
                AVG(EXTRACT(EPOCH FROM (t."completedAt" - t."calledAt")))
                    FILTER (WHERE t.status = 'COMPLETED' AND t."calledAt" IS NOT NULL AND t."completedAt" IS NOT NULL) AS consult,
                AVG(EXTRACT(EPOCH FROM (t."calledAt" - t."arrivedAt")))
                    FILTER (WHERE t."calledAt" IS NOT NULL AND t."arrivedAt" IS NOT NULL AND t."calledAt" >= t."arrivedAt") AS wait
            FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
            WHERE s."doctorId" = ${doctorId} AND s."date" = ${toDbDate(range.to)}::date`,
        prisma.doctorStats.findUnique({ where: { doctorId } }),
    ]);

    const per = (tokens: { status: string }[], ...st: string[]) =>
        tokens.filter((t) => st.includes(t.status)).length;
    const weekRows = new Map(
        week.map(
            (x) => [x.d, { tokens: x.tokens, completed: x.completed, noShow: x.no_show }] as const,
        ),
    );
    return {
        date: range.to,
        sessions: sessions.map((s) => ({
            sessionId: s.id,
            start: minutesToHHMM(s.startMinute),
            end: minutesToHHMM(s.endMinute),
            status: s.status,
            tokens: per(
                s.tokens,
                "BOOKED",
                "ARRIVED",
                "IN_CONSULTATION",
                "SKIPPED",
                "COMPLETED",
                "NO_SHOW",
            ),
            completed: per(s.tokens, "COMPLETED"),
            waiting: per(s.tokens, "ARRIVED"),
            notArrived: per(s.tokens, "BOOKED"),
            skipped: per(s.tokens, "SKIPPED"),
            noShow: per(s.tokens, "NO_SHOW"),
            startedAt: s.startedAt,
            closedAt: s.closedAt,
        })),
        totals: {
            completed: sessions.reduce((n2, s) => n2 + per(s.tokens, "COMPLETED"), 0),
            waiting: sessions.reduce((n2, s) => n2 + per(s.tokens, "ARRIVED"), 0),
            avgConsultMinutes: minutes(nullableNum(time[0]?.consult)),
            avgWaitMinutes: minutes(nullableNum(time[0]?.wait)),
        },
        /** Your usual numbers over the last 30 days (updated whenever a session closes). */
        usual: stats
            ? {
                  consultMinutes: minutes(stats.medianServiceSec),
                  noShowRate: Math.round(stats.noShowRate * 1000) / 10,
                  startsLateMinutes: minutes(stats.avgStartDelaySec),
              }
            : null,
        last7Days: fillSeries(weekRange, weekRows, { tokens: 0, completed: 0, noShow: 0 }),
    };
};

// ── Advanced reports (plan feature ADVANCED_REPORTS) ─────────────────────────

const assertAdvanced = (organizationId: string) =>
    assertFeature(organizationId, FEATURES.ADVANCED_REPORTS);

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** When patients are actually seen: a weekday × hour grid, and the busiest hours. */
export const peakHours = async (a: ClinicAccess, q: { from?: LocalDate; to?: LocalDate }) => {
    await assertAdvanced(a.organizationId);
    const w = await historyWindow(a.clinicId);
    const range = rangeOrError(q, w);
    const rows = await prisma.$queryRaw<{ dow: number; hour: number; n: number }[]>`
        SELECT EXTRACT(DOW FROM s."date")::int AS dow,
            EXTRACT(HOUR FROM (t."calledAt" AT TIME ZONE ${a.timezone}))::int AS hour,
            COUNT(*)::int AS n
        FROM "Token" t JOIN "QueueSession" s ON s.id = t."sessionId"
        WHERE t."clinicId" = ${a.clinicId} AND t."calledAt" IS NOT NULL AND ${inRange(range)}
        GROUP BY 1, 2`;
    const grid = WEEKDAYS.map((day, dow) => ({
        day,
        hours: Array.from(
            { length: 24 },
            (_, hour) => rows.find((r) => r.dow === dow && r.hour === hour)?.n ?? 0,
        ),
    }));
    const byHour = Array.from({ length: 24 }, (_, hour) => ({
        hour: `${String(hour).padStart(2, "0")}:00`,
        patients: rows.filter((r) => r.hour === hour).reduce((s, r) => s + r.n, 0),
    }));
    return {
        range,
        busiestHours: [...byHour]
            .filter((h) => h.patients > 0)
            .sort((x, y) => y.patients - x.patients)
            .slice(0, 3),
        byHour,
        byWeekday: grid.map((g) => ({ day: g.day, patients: g.hours.reduce((s, v) => s + v, 0) })),
        grid,
    };
};

/** Every token in the range as CSV (for Excel / accountants). At most 92 days per file. */
export const exportTokensCsv = async (a: ClinicAccess, q: { from?: LocalDate; to?: LocalDate }) => {
    await assertAdvanced(a.organizationId);
    const w = await historyWindow(a.clinicId);
    const range = rangeOrError(q, w);
    if (range.days > 92) throw errors.validation({ from: "Export at most 92 days at a time." });

    const rows = await prisma.$queryRaw<
        {
            date: string;
            start_minute: number;
            doctor: string;
            token_number: number;
            patient: string;
            phone: string | null;
            file_number: string | null;
            source: string;
            status: string;
            fee: number;
            paid: bigint;
            methods: string | null;
            booked_at: Date;
            arrived_at: Date | null;
            called_at: Date | null;
            completed_at: Date | null;
        }[]
    >`
        SELECT s."date"::text AS date, s."startMinute" AS start_minute, d."displayName" AS doctor,
            t."tokenNumber" AS token_number, pt.name AS patient, pa.phone, pt."fileNumber" AS file_number,
            t.source::text AS source, t.status::text AS status, t."feePaise" AS fee,
            COALESCE(SUM(${NET}) FILTER (WHERE ${RECEIVED}), 0)::bigint AS paid,
            STRING_AGG(DISTINCT p.method::text, '+') FILTER (WHERE ${RECEIVED}) AS methods,
            t."bookedAt" AS booked_at, t."arrivedAt" AS arrived_at, t."calledAt" AS called_at, t."completedAt" AS completed_at
        FROM "Token" t
        JOIN "QueueSession" s ON s.id = t."sessionId"
        JOIN "Doctor" d ON d.id = s."doctorId"
        JOIN "Patient" pt ON pt.id = t."patientId"
        LEFT JOIN "PatientAccount" pa ON pa.id = pt."accountId"
        LEFT JOIN "Payment" p ON p."tokenId" = t.id
        WHERE t."clinicId" = ${a.clinicId} AND ${inRange(range)}
        GROUP BY t.id, s."date", s."startMinute", d."displayName", pt.name, pa.phone, pt."fileNumber"
        ORDER BY s."date", s."startMinute", t."tokenNumber"`;

    const local = (d: Date | null) =>
        d
            ? d.toLocaleString("en-GB", { timeZone: a.timezone, hour12: false }).replace(",", "")
            : "";
    const lines = [
        csvRow([
            "Date",
            "Session",
            "Doctor",
            "Token",
            "Patient",
            "Mobile",
            "File no.",
            "Booked via",
            "Status",
            "Fee (₹)",
            "Paid (₹)",
            "Paid by",
            "Booked at",
            "Arrived at",
            "Called at",
            "Completed at",
        ]),
        ...rows.map((r) =>
            csvRow([
                r.date,
                minutesToHHMM(r.start_minute),
                r.doctor,
                r.token_number,
                r.patient,
                r.phone,
                r.file_number,
                r.source,
                r.status,
                (r.fee / 100).toFixed(2),
                (Number(r.paid) / 100).toFixed(2),
                r.methods,
                local(r.booked_at),
                local(r.arrived_at),
                local(r.called_at),
                local(r.completed_at),
            ]),
        ),
    ];
    return {
        filename: `tokens_${range.from}_to_${range.to}.csv`,
        // BOM so Excel opens ₹ and Indian names correctly
        csv: "\uFEFF" + lines.join("\r\n") + "\r\n",
        rows: rows.length,
    };
};
