-- Plans become fully configurable by the super admin:
--   * typed limits (null = unlimited): maxClinics (now optional), maxStaff, maxTokensPerDayPerClinic
--   * featureKeys: the switches the app actually checks (keys of the new Feature catalogue)
--   * "features" (pricing-page text) is RENAMED to "highlights" so it isn't confused with the switches
-- plus OrganizationOverride: a custom deal for one customer on top of their plan.

-- Plan: keep the existing marketing text (rename, don't drop)
ALTER TABLE "Plan" RENAME COLUMN "features" TO "highlights";
ALTER TABLE "Plan"
    ADD COLUMN "featureKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "maxStaff" INTEGER,
    ADD COLUMN "maxTokensPerDayPerClinic" INTEGER,
    ALTER COLUMN "maxClinics" DROP NOT NULL;

-- CreateTable
CREATE TABLE "Feature" (
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Feature_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "OrganizationOverride" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "limits" JSONB NOT NULL DEFAULT '{}',
    "addFeatureKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "removeFeatureKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reason" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "createdByPlatformUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationOverride_organizationId_key" ON "OrganizationOverride"("organizationId");

-- AddForeignKey
ALTER TABLE "OrganizationOverride" ADD CONSTRAINT "OrganizationOverride_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationOverride" ADD CONSTRAINT "OrganizationOverride_createdByPlatformUserId_fkey" FOREIGN KEY ("createdByPlatformUserId") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Data ─────────────────────────────────────────────────────────────────────
-- The starting feature catalogue (the super admin can rename / reorder / add more later).
INSERT INTO "Feature" ("key", "name", "description", "category", "sortOrder", "updatedAt") VALUES
    ('CUSTOM_FORM_FIELDS', 'Custom registration fields', 'Add your own questions to the booking form (address, blood group, …).', 'Booking', 10, CURRENT_TIMESTAMP),
    ('ADVANCE_BOOKING', 'Advance booking', 'Patients can book for future days, not only today.', 'Booking', 20, CURRENT_TIMESTAMP),
    ('ONLINE_PAYMENTS', 'Online payments', 'Patients pay by UPI / card when booking; money goes to your account.', 'Payments', 30, CURRENT_TIMESTAMP),
    ('SMS_ALERTS', 'SMS alerts', 'Token confirmations and "your turn is near" by SMS.', 'Notifications', 40, CURRENT_TIMESTAMP),
    ('WHATSAPP_ALERTS', 'WhatsApp alerts', 'The same alerts on WhatsApp.', 'Notifications', 50, CURRENT_TIMESTAMP),
    ('TV_DISPLAY', 'TV display board', 'Show the live queue on a TV in the waiting room.', 'Queue', 60, CURRENT_TIMESTAMP),
    ('ADVANCED_REPORTS', 'Advanced reports', 'Doctor performance, peak hours, no-show rates and exports.', 'Reports', 70, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- Existing plans keep everything they had: grandfather them with every feature (the super admin
-- trims plans afterwards). Nobody loses a feature because this migration ran.
UPDATE "Plan" SET "featureKeys" = ARRAY(SELECT "key" FROM "Feature" ORDER BY "sortOrder");
