-- Money totals move from INT (max 2,147,483,647 paise, about Rs 2.14 crore) to BIGINT.
-- Single amounts (fees, payments, prices, invoices) stay INT: one transaction never gets near the limit.
-- Widening INT -> BIGINT keeps every existing value; no data is lost.

ALTER TABLE "PlatformDailyMetrics"
    ALTER COLUMN "mrrPaise" SET DATA TYPE BIGINT,
    ALTER COLUMN "revenuePaise" SET DATA TYPE BIGINT,
    ALTER COLUMN "messagingCostPaise" SET DATA TYPE BIGINT;

ALTER TABLE "DailyDoctorStats"
    ALTER COLUMN "revenuePaise" SET DATA TYPE BIGINT;
