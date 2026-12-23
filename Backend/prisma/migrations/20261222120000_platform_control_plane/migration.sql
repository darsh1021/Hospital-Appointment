-- Platform control plane (schema v2): PlatformUser replaces User.isPlatformAdmin,
-- plan prices move to PlanPrice, plus invoices, usage, metrics and support grants.
-- Contains a hand-written data migration (see the DATA MIGRATION block).

-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('SUPER_ADMIN', 'FINANCE', 'SUPPORT');

-- CreateEnum
CREATE TYPE "BillingInterval" AS ENUM ('MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'DUE', 'PAID', 'FAILED', 'VOID', 'REFUNDED');

-- CreateEnum
CREATE TYPE "UsageMetric" AS ENUM ('TOKENS_ISSUED', 'SMS_SENT', 'WHATSAPP_SENT');

-- CreateEnum
CREATE TYPE "SupportAccessScope" AS ENUM ('READ_ONLY', 'READ_WRITE');

-- AlterEnum
ALTER TYPE "SubscriptionStatus" ADD VALUE 'SUSPENDED';

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "actorPlatformUserId" TEXT,
ADD COLUMN     "supportGrantId" TEXT;

-- AlterTable
ALTER TABLE "Plan" ADD COLUMN     "description" TEXT,
ADD COLUMN     "features" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "isPublic" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "gateway" TEXT,
ADD COLUMN     "gatewayCustomerId" TEXT,
ADD COLUMN     "gatewaySubscriptionId" TEXT,
ADD COLUMN     "planPriceId" TEXT,
ADD COLUMN     "pricePaise" INTEGER,
ADD COLUMN     "trialEndsAt" TIMESTAMPTZ(3);


-- CreateTable
CREATE TABLE "PlatformUser" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "PlatformRole" NOT NULL,
    "totpSecret" TEXT,
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSession" (
    "id" TEXT NOT NULL,
    "platformUserId" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "userAgent" TEXT,
    "ip" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanPrice" (
    "id" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "interval" "BillingInterval" NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "gatewayPlanId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlanPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformInvoice" (
    "id" TEXT NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "subscriptionId" TEXT,
    "planPriceId" TEXT,
    "periodStart" TIMESTAMPTZ(3) NOT NULL,
    "periodEnd" TIMESTAMPTZ(3) NOT NULL,
    "subtotalPaise" INTEGER NOT NULL,
    "gstRateBps" INTEGER NOT NULL DEFAULT 1800,
    "gstPaise" INTEGER NOT NULL,
    "taxBreakup" JSONB,
    "totalPaise" INTEGER NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'DUE',
    "billingName" TEXT NOT NULL,
    "billingGstin" TEXT,
    "billingState" TEXT,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "paidAt" TIMESTAMPTZ(3),
    "gateway" TEXT,
    "gatewayPaymentId" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageRecord" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "metric" "UsageMetric" NOT NULL,
    "periodMonth" DATE NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "costPaise" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "UsageRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformDailyMetrics" (
    "date" DATE NOT NULL,
    "mrrPaise" INTEGER NOT NULL,
    "revenuePaise" INTEGER NOT NULL,
    "activeOrganizations" INTEGER NOT NULL,
    "trialingOrganizations" INTEGER NOT NULL,
    "newOrganizations" INTEGER NOT NULL,
    "churnedOrganizations" INTEGER NOT NULL,
    "activeClinics" INTEGER NOT NULL,
    "tokensIssued" INTEGER NOT NULL,
    "smsSent" INTEGER NOT NULL,
    "whatsappSent" INTEGER NOT NULL,
    "messagingCostPaise" INTEGER NOT NULL,
    "computedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformDailyMetrics_pkey" PRIMARY KEY ("date")
);

-- CreateTable
CREATE TABLE "SupportAccessGrant" (
    "id" TEXT NOT NULL,
    "platformUserId" TEXT NOT NULL,
    "grantedById" TEXT,
    "organizationId" TEXT NOT NULL,
    "clinicId" TEXT,
    "scope" "SupportAccessScope" NOT NULL DEFAULT 'READ_ONLY',
    "reason" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportAccessGrant_pkey" PRIMARY KEY ("id")
);

-- =====================================================================
-- DATA MIGRATION (hand-written)
-- =====================================================================

-- 4a. Move platform admins out of the customer User table into PlatformUser.
INSERT INTO "PlatformUser" ("id", "name", "email", "passwordHash", "role", "isActive", "lastLoginAt", "createdAt", "updatedAt")
SELECT "id", "name", "email", "passwordHash", 'SUPER_ADMIN', "isActive", "lastLoginAt", "createdAt", CURRENT_TIMESTAMP
FROM "User"
WHERE "isPlatformAdmin" = true AND "email" IS NOT NULL;

-- Their old customer-side sessions are no longer valid.
DELETE FROM "AuthSession" a USING "User" u
WHERE a."userId" = u."id" AND u."isPlatformAdmin" = true;

-- Remove the moved rows from User, unless something still references them
-- (then the person is also a real customer user and keeps that account).
DELETE FROM "User" u
WHERE u."isPlatformAdmin" = true AND u."email" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "OrganizationMember" x WHERE x."userId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "Membership" x WHERE x."userId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "Doctor" x WHERE x."userId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "Token" x WHERE x."bookedById" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "QueueEvent" x WHERE x."actorUserId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "Payment" x WHERE x."collectedByUserId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "AuditLog" x WHERE x."actorUserId" = u."id");

ALTER TABLE "User" DROP COLUMN "isPlatformAdmin";

-- 4b. Each plan's old monthly price becomes its first PlanPrice row.
INSERT INTO "PlanPrice" ("id", "planId", "interval", "amountPaise", "currency", "isActive", "createdAt", "updatedAt")
SELECT 'price_' || "id" || '_monthly', "id", 'MONTHLY', "priceMonthlyPaise", 'INR', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Plan";

-- 4c. Point every existing subscription at its plan's monthly price and copy the amount.
UPDATE "Subscription" s
SET "planPriceId" = pp."id", "pricePaise" = pp."amountPaise"
FROM "PlanPrice" pp
WHERE pp."planId" = s."planId" AND pp."interval" = 'MONTHLY';

ALTER TABLE "Subscription" ALTER COLUMN "planPriceId" SET NOT NULL;
ALTER TABLE "Subscription" ALTER COLUMN "pricePaise" SET NOT NULL;

ALTER TABLE "Plan" DROP COLUMN "priceMonthlyPaise";

-- =====================================================================
-- END DATA MIGRATION
-- =====================================================================

-- CreateIndex
CREATE UNIQUE INDEX "PlatformUser_email_key" ON "PlatformUser"("email");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformSession_refreshTokenHash_key" ON "PlatformSession"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "PlatformSession_platformUserId_idx" ON "PlatformSession"("platformUserId");

-- CreateIndex
CREATE UNIQUE INDEX "PlanPrice_gatewayPlanId_key" ON "PlanPrice"("gatewayPlanId");

-- CreateIndex
CREATE INDEX "PlanPrice_planId_isActive_idx" ON "PlanPrice"("planId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformInvoice_invoiceNumber_key" ON "PlatformInvoice"("invoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformInvoice_gatewayPaymentId_key" ON "PlatformInvoice"("gatewayPaymentId");

-- CreateIndex
CREATE INDEX "PlatformInvoice_organizationId_createdAt_idx" ON "PlatformInvoice"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "PlatformInvoice_status_paidAt_idx" ON "PlatformInvoice"("status", "paidAt");

-- CreateIndex
CREATE INDEX "UsageRecord_organizationId_periodMonth_idx" ON "UsageRecord"("organizationId", "periodMonth");

-- CreateIndex
CREATE UNIQUE INDEX "UsageRecord_clinicId_metric_periodMonth_key" ON "UsageRecord"("clinicId", "metric", "periodMonth");

-- CreateIndex
CREATE INDEX "SupportAccessGrant_organizationId_idx" ON "SupportAccessGrant"("organizationId");

-- CreateIndex
CREATE INDEX "SupportAccessGrant_platformUserId_expiresAt_idx" ON "SupportAccessGrant"("platformUserId", "expiresAt");

-- CreateIndex
CREATE INDEX "AuditLog_actorPlatformUserId_at_idx" ON "AuditLog"("actorPlatformUserId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_gatewaySubscriptionId_key" ON "Subscription"("gatewaySubscriptionId");

-- CreateIndex
CREATE INDEX "Subscription_status_currentPeriodEnd_idx" ON "Subscription"("status", "currentPeriodEnd");

-- AddForeignKey
ALTER TABLE "PlatformSession" ADD CONSTRAINT "PlatformSession_platformUserId_fkey" FOREIGN KEY ("platformUserId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanPrice" ADD CONSTRAINT "PlanPrice_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_planPriceId_fkey" FOREIGN KEY ("planPriceId") REFERENCES "PlanPrice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformInvoice" ADD CONSTRAINT "PlatformInvoice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformInvoice" ADD CONSTRAINT "PlatformInvoice_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformInvoice" ADD CONSTRAINT "PlatformInvoice_planPriceId_fkey" FOREIGN KEY ("planPriceId") REFERENCES "PlanPrice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UsageRecord" ADD CONSTRAINT "UsageRecord_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UsageRecord" ADD CONSTRAINT "UsageRecord_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportAccessGrant" ADD CONSTRAINT "SupportAccessGrant_platformUserId_fkey" FOREIGN KEY ("platformUserId") REFERENCES "PlatformUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportAccessGrant" ADD CONSTRAINT "SupportAccessGrant_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportAccessGrant" ADD CONSTRAINT "SupportAccessGrant_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_actorPlatformUserId_fkey" FOREIGN KEY ("actorPlatformUserId") REFERENCES "PlatformUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

