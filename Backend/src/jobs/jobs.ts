import { prisma } from "../config/db.js";
import {
    autoCloseSession,
    refreshDailySummary,
    refreshDoctorStats,
} from "../modules/queue/queue.service.js";
import { monthlyEquivalent } from "../utils/money.js";
import {
    DEFAULT_TZ,
    addDays,
    fromDbDate,
    localDate,
    toDbDate,
    zonedTimeToUtc,
} from "../utils/time.js";

/**
 * Background jobs. Each one is safe to run twice (it only writes what is missing or recomputes
 * a total), so a restart or a manual run never double-counts. The scheduler (scheduler.ts)
 * decides when they run; the super admin can also run them by hand.
 */

export type JobResult = Record<string, number | string>;

/**
 * Close sessions the doctor forgot to close: still open `autoCloseAfterMinutes` (the clinic
 * owner's setting) after their planned end. Exactly like pressing Close: patients not seen become
 * no-shows / are cancelled, statistics and the day's summary are updated, screens are told.
 */
export const autoCloseSessions = async (now = new Date()): Promise<JobResult> => {
    // Candidates: not closed, dated up to tomorrow (UTC) to cover every time zone; checked exactly below.
    const candidates = await prisma.queueSession.findMany({
        where: {
            status: { not: "CLOSED" },
            date: { lte: toDbDate(addDays(now.toISOString().slice(0, 10), 1)) },
            clinic: { autoCloseAfterMinutes: { not: null } },
        },
        select: {
            id: true,
            clinicId: true,
            date: true,
            endMinute: true,
            clinic: { select: { timezone: true, autoCloseAfterMinutes: true } },
        },
        take: 500,
    });
    let closed = 0;
    for (const s of candidates) {
        const after = s.clinic.autoCloseAfterMinutes!;
        const due = new Date(
            zonedTimeToUtc(fromDbDate(s.date), s.endMinute, s.clinic.timezone).getTime() +
                after * 60_000,
        );
        if (due > now) continue;
        if (await autoCloseSession(s.clinicId, s.id, now)) closed++;
    }
    return { checked: candidates.length, closed };
};

/**
 * Nightly: refresh every doctor's day summaries (yesterday and today, e.g. payments taken after
 * the session closed) and their 30-day statistics used by the waiting-time estimate.
 */
export const refreshDoctorStatistics = async (now = new Date()): Promise<JobResult> => {
    const since = toDbDate(addDays(now.toISOString().slice(0, 10), -2));
    const sessions = await prisma.queueSession.findMany({
        where: { date: { gte: since } },
        select: { doctorId: true, clinicId: true, date: true },
        distinct: ["doctorId", "date"],
    });
    const doctors = new Map<string, string>();
    for (const s of sessions) {
        await refreshDailySummary(s.doctorId, s.clinicId, fromDbDate(s.date));
        doctors.set(s.doctorId, s.clinicId);
    }
    for (const [doctorId, clinicId] of doctors) await refreshDoctorStats(doctorId, clinicId, now);
    return { daySummaries: sessions.length, doctors: doctors.size };
};

/**
 * Nightly: one row of platform numbers for a day (the super admin's trend charts): MRR, revenue,
 * customers active / trialing / new / churned, clinics, tokens, messages and their cost.
 * Day = India date (the platform's reporting time zone). Default: yesterday.
 */
export const snapshotPlatformMetrics = async (
    now = new Date(),
    day?: string,
): Promise<JobResult> => {
    const date = day ?? addDays(localDate(now, DEFAULT_TZ), -1);
    const start = zonedTimeToUtc(date, 0, DEFAULT_TZ);
    const end = zonedTimeToUtc(addDays(date, 1), 0, DEFAULT_TZ);
    const within = { gte: start, lt: end };

    const [
        active,
        trialing,
        newOrgs,
        churned,
        activeClinics,
        tokensIssued,
        paidInvoices,
        messages,
    ] = await Promise.all([
        prisma.subscription.findMany({
            where: { status: "ACTIVE", createdAt: { lt: end } },
            select: {
                pricePaise: true,
                planPrice: { select: { interval: true } },
                organizationId: true,
            },
        }),
        prisma.subscription.findMany({
            where: { status: "TRIALING", createdAt: { lt: end } },
            select: { organizationId: true },
        }),
        prisma.organization.count({ where: { createdAt: within } }),
        prisma.subscription.count({ where: { cancelledAt: within } }),
        prisma.clinic.count({ where: { isActive: true, createdAt: { lt: end } } }),
        prisma.token.count({
            where: { status: { not: "CANCELLED" }, session: { date: toDbDate(date) } },
        }),
        prisma.platformInvoice.aggregate({
            where: { status: "PAID", paidAt: within },
            _sum: { totalPaise: true },
        }),
        prisma.notificationLog.groupBy({
            by: ["channel"],
            where: { status: { in: ["SENT", "DELIVERED"] }, createdAt: within },
            _count: { _all: true },
            _sum: { costPaise: true },
        }),
    ]);

    const mrr = active.reduce(
        (sum, s) => sum + monthlyEquivalent(s.pricePaise, s.planPrice.interval),
        0,
    );
    const sent = (ch: string) => messages.find((m) => m.channel === ch)?._count._all ?? 0;
    const data = {
        mrrPaise: BigInt(mrr),
        revenuePaise: BigInt(paidInvoices._sum.totalPaise ?? 0),
        activeOrganizations: new Set(active.map((s) => s.organizationId)).size,
        trialingOrganizations: new Set(trialing.map((s) => s.organizationId)).size,
        newOrganizations: newOrgs,
        churnedOrganizations: churned,
        activeClinics,
        tokensIssued,
        smsSent: sent("SMS"),
        whatsappSent: sent("WHATSAPP"),
        messagingCostPaise: BigInt(messages.reduce((s, m) => s + (m._sum.costPaise ?? 0), 0)),
        computedAt: now,
    };
    await prisma.platformDailyMetrics.upsert({
        where: { date: toDbDate(date) },
        create: { date: toDbDate(date), ...data },
        update: data,
    });
    return { date, mrrPaise: mrr, activeOrganizations: data.activeOrganizations, tokensIssued };
};

/** Nightly housekeeping: old one-time codes and long-expired login sessions. */
export const cleanUp = async (now = new Date()): Promise<JobResult> => {
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    const [otps, sessions, platformSessions] = await Promise.all([
        prisma.otpChallenge.deleteMany({ where: { createdAt: { lt: weekAgo } } }),
        prisma.authSession.deleteMany({ where: { expiresAt: { lt: weekAgo } } }),
        prisma.platformSession.deleteMany({ where: { expiresAt: { lt: weekAgo } } }),
    ]);
    return {
        otpChallenges: otps.count,
        sessions: sessions.count,
        platformSessions: platformSessions.count,
    };
};

/** Every job, by name (used by the scheduler and the super admin's "run now"). */
export const JOBS = {
    "auto-close-sessions": {
        run: autoCloseSessions,
        schedule: "every 5 minutes",
        description: "Close sessions the doctor forgot, at each clinic owner's auto-close time",
    },
    "doctor-statistics": {
        run: refreshDoctorStatistics,
        schedule: "nightly 02:30 IST",
        description: "Refresh doctors' day summaries and 30-day statistics",
    },
    "platform-metrics": {
        run: snapshotPlatformMetrics,
        schedule: "nightly 02:30 IST",
        description: "Yesterday's platform numbers (MRR, customers, tokens, messages)",
    },
    "clean-up": {
        run: cleanUp,
        schedule: "nightly 02:30 IST",
        description: "Delete old one-time codes and long-expired sessions",
    },
} as const;

export type JobName = keyof typeof JOBS;
