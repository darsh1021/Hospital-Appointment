-- 1. Advance booking becomes a plan LIMIT the super admin sets (days), not an on/off feature:
--    maxAdvanceBookingDays: 0 = same day only, NULL = no limit. The clinic owner picks their own
--    advanceBookingDays up to it.
-- 2. dashboardHistoryDays: how many past days of tokens the owner / reception dashboards show
--    (set by the organization owner; tokens themselves are never deleted).

ALTER TABLE "Plan" ADD COLUMN "maxAdvanceBookingDays" INTEGER;
ALTER TABLE "Clinic" ADD COLUMN "dashboardHistoryDays" INTEGER NOT NULL DEFAULT 30;

-- Carry over what each plan allowed before: plans that had the ADVANCE_BOOKING switch get 7 days,
-- the others 0 (same day only). The super admin changes these afterwards.
UPDATE "Plan" SET "maxAdvanceBookingDays" = CASE WHEN 'ADVANCE_BOOKING' = ANY("featureKeys") THEN 7 ELSE 0 END;

-- Retire the old switch everywhere it was referenced.
UPDATE "Plan" SET "featureKeys" = array_remove("featureKeys", 'ADVANCE_BOOKING');
UPDATE "OrganizationOverride"
    SET "addFeatureKeys" = array_remove("addFeatureKeys", 'ADVANCE_BOOKING'),
        "removeFeatureKeys" = array_remove("removeFeatureKeys", 'ADVANCE_BOOKING');
DELETE FROM "Feature" WHERE "key" = 'ADVANCE_BOOKING';
