import { prisma } from "../../config/db.js";
import { AppError } from "../../utils/errors.js";
import { type LocalDate, addDays, diffDays, localDate } from "../../utils/time.js";

/**
 * How far back the owner's and reception dashboards may look (Clinic.dashboardHistoryDays, set by
 * the organization owner). Tokens are never deleted: this only limits what the screens list.
 * "30 days" = today and the 29 days before it. Future dates are always visible.
 */
export const historyWindow = async (clinicId: string, now = new Date()) => {
    const c = await prisma.clinic.findUniqueOrThrow({
        where: { id: clinicId },
        select: { timezone: true, dashboardHistoryDays: true },
    });
    const today = localDate(now, c.timezone);
    return {
        days: c.dashboardHistoryDays,
        today,
        earliest: addDays(today, -(c.dashboardHistoryDays - 1)),
    };
};

export const assertInHistory = (w: { days: number; earliest: LocalDate }, date: LocalDate) => {
    if (diffDays(w.earliest, date) < 0) {
        throw new AppError(
            403,
            "FORBIDDEN",
            `Dashboards show the last ${w.days} days. The organization owner can change this in clinic settings.`,
            { historyDays: w.days, earliestDate: w.earliest },
        );
    }
};
