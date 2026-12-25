-- The clinic owner's payout details (UPI ID and/or bank account) where patient payments go.
-- The bank account number is stored encrypted by the application.

-- CreateEnum
CREATE TYPE "PayoutVerificationStatus" AS ENUM ('UNVERIFIED', 'VERIFIED', 'FAILED');

-- CreateTable
CREATE TABLE "PayoutAccount" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "upiId" TEXT,
    "accountHolderName" TEXT,
    "bankAccountNumberEnc" TEXT,
    "bankAccountLast4" TEXT,
    "ifsc" TEXT,
    "bankName" TEXT,
    "verificationStatus" "PayoutVerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "gatewayAccountId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PayoutAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PayoutAccount_organizationId_key" ON "PayoutAccount"("organizationId");

-- AddForeignKey
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

