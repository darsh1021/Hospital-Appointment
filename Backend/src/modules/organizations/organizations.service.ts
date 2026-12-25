import type { PayoutAccount, Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import { env } from "../../config/env.js";
import type { OrganizationAccess } from "../../middleware/organizationAccess.js";
import { verifyPassword } from "../../utils/crypto.js";
import { errors } from "../../utils/errors.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { encryptSecret } from "../../utils/secretBox.js";
import { type Actor, recordAudit } from "../audit/audit.service.js";
import { getEntitlements, getUsage } from "../entitlements/entitlements.service.js";
import type {
    PayoutDetailsInput,
    ReplacePayoutInput,
    UpdateOrganizationInput,
} from "./organizations.validation.js";
import { bankCodeFromIfsc, maskAccountNumber } from "./payout.rules.js";

/**
 * The organization (the clinic owner's business): its details, plan, and payout account, i.e.
 * where patients' online payments go. One payout account per organization for now.
 */

/** What the API shows: never the full account number. */
export const toPayoutView = (p: PayoutAccount | null) =>
    p && {
        upiId: p.upiId,
        bankAccount: p.bankAccountLast4
            ? {
                  accountHolderName: p.accountHolderName,
                  accountNumber: maskAccountNumber(p.bankAccountLast4),
                  ifsc: p.ifsc,
                  bankName: p.bankName ?? (p.ifsc ? bankCodeFromIfsc(p.ifsc) : null),
              }
            : null,
        verificationStatus: p.verificationStatus,
        updatedAt: p.updatedAt,
    };

/** Payout details → database columns (account number encrypted, last 4 kept for display). */
export const payoutColumns = (d: PayoutDetailsInput) => ({
    upiId: d.upiId ?? null,
    accountHolderName: d.bankAccount?.accountHolderName ?? null,
    bankAccountNumberEnc: d.bankAccount
        ? encryptSecret(d.bankAccount.accountNumber, env.PAYOUT_ENCRYPTION_KEY)
        : null,
    bankAccountLast4: d.bankAccount ? d.bankAccount.accountNumber.slice(-4) : null,
    ifsc: d.bankAccount?.ifsc ?? null,
    bankName: d.bankAccount?.bankName ?? null,
    // New details haven't been checked yet (a penny-drop / gateway check sets VERIFIED later)
    verificationStatus: "UNVERIFIED" as const,
    gatewayAccountId: null,
});

/** For the audit log: what changed, without the account number. */
const payoutAuditDiff = (d: PayoutDetailsInput): Prisma.InputJsonValue => ({
    upiId: d.upiId ?? null,
    bankAccount: d.bankAccount
        ? {
              accountNumber: maskAccountNumber(d.bankAccount.accountNumber.slice(-4)),
              ifsc: d.bankAccount.ifsc,
          }
        : null,
});

export const getOrganization = async (o: OrganizationAccess) => {
    const org = await prisma.organization.findUniqueOrThrow({
        where: { id: o.organizationId },
        include: {
            payoutAccount: true,
            subscriptions: {
                orderBy: { createdAt: "desc" },
                take: 1,
                include: {
                    plan: {
                        select: { code: true, name: true, maxClinics: true, maxDoctors: true },
                    },
                },
            },
            _count: { select: { clinics: { where: { isActive: true } } } },
        },
    });
    const sub = org.subscriptions[0];
    const [entitlements, usage] = await Promise.all([
        getEntitlements(o.organizationId),
        getUsage(o.organizationId),
    ]);
    return {
        organization: {
            id: org.id,
            name: org.name,
            billingEmail: org.billingEmail,
            billingPhone: org.billingPhone,
            gstin: org.gstin,
            activeClinics: org._count.clinics,
        },
        subscription: sub
            ? {
                  plan: sub.plan,
                  status: sub.status,
                  state: o.subscription,
                  trialEndsAt: sub.trialEndsAt,
                  currentPeriodEnd: sub.currentPeriodEnd,
              }
            : null,
        /** What the plan (plus any custom deal) allows, and how much is used: "3 of 5 staff". */
        entitlements: { ...entitlements, usage },
        payoutAccount: toPayoutView(org.payoutAccount),
        you: { orgRole: o.orgRole },
    };
};

export const updateOrganization = async (
    o: OrganizationAccess,
    actor: Actor,
    input: UpdateOrganizationInput,
) => {
    const data: Prisma.OrganizationUpdateInput = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.billingEmail !== undefined) data.billingEmail = input.billingEmail;
    if (input.gstin !== undefined) data.gstin = input.gstin;
    if (input.billingPhone !== undefined) {
        if (!input.billingPhone) data.billingPhone = null;
        else {
            const phone = normalizeIndianMobile(input.billingPhone);
            if (!phone)
                throw errors.validation({
                    billingPhone: "Enter a valid 10-digit Indian mobile number.",
                });
            data.billingPhone = phone;
        }
    }
    await prisma.organization.update({ where: { id: o.organizationId }, data });
    await recordAudit({
        actorUserId: actor.userId,
        action: "organization.update",
        entityType: "Organization",
        entityId: o.organizationId,
        diff: input as Prisma.InputJsonValue,
        ip: actor.ip,
    });
    return getOrganization(o);
};

export const getPayoutAccount = async (o: OrganizationAccess) => ({
    payoutAccount: toPayoutView(
        await prisma.payoutAccount.findUnique({ where: { organizationId: o.organizationId } }),
    ),
});

/**
 * Set or replace where patient payments go. Owner only (enforced by the route), and the owner
 * must re-enter their password. The new details start as UNVERIFIED.
 */
export const replacePayoutAccount = async (
    o: OrganizationAccess,
    actor: Actor,
    input: ReplacePayoutInput,
) => {
    const user = await prisma.user.findUniqueOrThrow({
        where: { id: actor.userId },
        select: { passwordHash: true },
    });
    if (!(await verifyPassword(input.password, user.passwordHash))) {
        throw errors.validation({ password: "Password is wrong." });
    }

    const columns = payoutColumns(input.payout);
    const payout = await prisma.payoutAccount.upsert({
        where: { organizationId: o.organizationId },
        create: { organizationId: o.organizationId, ...columns },
        update: columns,
    });
    await recordAudit({
        actorUserId: actor.userId,
        action: "organization.payout.replace",
        entityType: "Organization",
        entityId: o.organizationId,
        diff: payoutAuditDiff(input.payout),
        ip: actor.ip,
    });
    return { payoutAccount: toPayoutView(payout) };
};
