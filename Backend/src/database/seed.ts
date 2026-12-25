import { prisma } from "../config/db.js";
import { hashPassword } from "../utils/crypto.js";

/**
 * Development seed for schema v2 (see docs/DATABASE_DESIGN.md).
 * Every step is idempotent: safe to run on an empty DB or on one seeded by an older version.
 *
 * CONTROL PLANE (us)
 *   Plans         clinic-1 (Rs 500/mo, Rs 5,000/yr), clinic-2 (Rs 900/mo, Rs 9,000/yr) with features
 *   PlatformUser  superadmin@platform.test (SUPER_ADMIN), finance@platform.test (FINANCE),
 *                 support@platform.test (SUPPORT)
 *   Billing demo  2 paid GST invoices, December usage, 7 days of platform metrics, 1 support grant
 *
 * TENANT PLANE (a customer)
 *   Organization  "Mehta Healthcare" on clinic-2 monthly
 *     Owner       dr.mehta@clinic.test: OWNER of the org + DOCTOR at the Skin clinic
 *     Clinic 1    Mehta Skin Clinic: receptionist riya@clinic.test
 *     Clinic 2    Mehta Dental Clinic: doctor dr.shah@clinic.test, receptionist amit@clinic.test
 *   Schedules     Mon–Sat, morning 10:00–13:00 and evening 17:00–21:00
 *
 * All logins use DEV_SEED_PASSWORD (default below). Dev only: never runs in production.
 */
const DEV_PASSWORD = process.env.DEV_SEED_PASSWORD ?? "DevPassword@123";

const MORNING = { startMinute: 10 * 60, endMinute: 13 * 60, label: "Morning OPD" };
const EVENING = { startMinute: 17 * 60, endMinute: 21 * 60, label: "Evening OPD" };
const MON_TO_SAT = [1, 2, 3, 4, 5, 6];
const DAY_MS = 24 * 60 * 60 * 1000;

const PLANS = [
    {
        code: "clinic-1",
        name: "Single clinic",
        description: "Everything one clinic needs to run a live token queue.",
        highlights: [
            "Online token booking",
            "Live queue tracking",
            "Reception desk booking",
            "Up to 5 staff, 100 tokens a day",
            "SMS alerts (500/month)",
        ],
        featureKeys: ["SMS_ALERTS"],
        maxClinics: 1,
        maxStaff: 5,
        maxDoctors: 2,
        maxTokensPerDayPerClinic: 100,
        maxAdvanceBookingDays: 0, // same day only
        smsCreditsMonthly: 500,
        sortOrder: 1,
        monthlyPaise: 50000,
        yearlyPaise: 500000, // 2 months free
    },
    {
        code: "clinic-2",
        name: "Two clinics",
        description: "Run two isolated clinics from one account and switch between them.",
        highlights: [
            "Everything in Single clinic",
            "2 clinics, one login",
            "Custom registration fields",
            "Online payments to your bank / UPI",
            "WhatsApp alerts",
            "SMS alerts (1000/month)",
        ],
        featureKeys: [
            "CUSTOM_FORM_FIELDS",
            "ONLINE_PAYMENTS",
            "SMS_ALERTS",
            "WHATSAPP_ALERTS",
            "ADVANCED_REPORTS",
        ],
        maxClinics: 2,
        maxStaff: 15,
        maxDoctors: 6,
        maxTokensPerDayPerClinic: 300,
        maxAdvanceBookingDays: 7,
        smsCreditsMonthly: 1000,
        sortOrder: 2,
        monthlyPaise: 90000,
        yearlyPaise: 900000,
    },
];

const PLATFORM_STAFF = [
    { name: "Platform Admin", email: "superadmin@platform.test", role: "SUPER_ADMIN" as const },
    { name: "Finance Desk", email: "finance@platform.test", role: "FINANCE" as const },
    { name: "Support Desk", email: "support@platform.test", role: "SUPPORT" as const },
];

export const seedData = async () => {
    if (process.env.NODE_ENV === "production") return;

    const passwordHash = await hashPassword(DEV_PASSWORD);
    await seedPlans();
    await seedPlatformStaff(passwordHash);
    await seedDemoCustomer(passwordHash);
    await seedPlatformActivity();
    console.log("Seed: done. All logins use DEV_SEED_PASSWORD (see seed.ts).");
};

// ── Control plane: plans + immutable prices (starting values; super admin edits them) ──
async function seedPlans() {
    for (const p of PLANS) {
        const plan = await prisma.plan.upsert({
            where: { code: p.code },
            create: {
                code: p.code,
                name: p.name,
                description: p.description,
                highlights: p.highlights,
                featureKeys: p.featureKeys,
                maxClinics: p.maxClinics,
                maxStaff: p.maxStaff,
                maxDoctors: p.maxDoctors,
                maxTokensPerDayPerClinic: p.maxTokensPerDayPerClinic,
                maxAdvanceBookingDays: p.maxAdvanceBookingDays,
                smsCreditsMonthly: p.smsCreditsMonthly,
                sortOrder: p.sortOrder,
            },
            // Create-only: after the first start the super admin owns the plans (limits, features,
            // text). Re-running the seed must never undo their edits.
            update: {},
        });
        // Prices are never edited: only create the ones that don't exist yet
        for (const [interval, amountPaise] of [
            ["MONTHLY", p.monthlyPaise],
            ["YEARLY", p.yearlyPaise],
        ] as const) {
            const exists = await prisma.planPrice.findFirst({
                where: { planId: plan.id, interval, amountPaise },
            });
            if (!exists)
                await prisma.planPrice.create({ data: { planId: plan.id, interval, amountPaise } });
        }
    }
}

// ── Control plane: our own staff (separate from customer User table) ─────────
async function seedPlatformStaff(passwordHash: string) {
    for (const s of PLATFORM_STAFF) {
        await prisma.platformUser.upsert({
            where: { email: s.email },
            create: { ...s, passwordHash },
            update: {}, // never overwrite an existing password/role
        });
    }
}

// ── Tenant plane: one demo customer ──────────────────────────────────────────
async function seedDemoCustomer(passwordHash: string) {
    if ((await prisma.organization.count()) > 0) return;

    const monthly = await prisma.planPrice.findFirstOrThrow({
        where: { plan: { code: "clinic-2" }, interval: "MONTHLY", isActive: true },
    });

    await prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({
            data: {
                name: "Mehta Healthcare",
                billingEmail: "accounts@mehtahealth.test",
                gstin: "27ABCDE1234F1Z5",
            },
        });
        const now = new Date();
        await tx.subscription.create({
            data: {
                organizationId: org.id,
                planId: monthly.planId,
                planPriceId: monthly.id,
                pricePaise: monthly.amountPaise,
                status: "ACTIVE",
                currentPeriodStart: now,
                currentPeriodEnd: new Date(now.getTime() + 30 * DAY_MS),
            },
        });

        const skin = await tx.clinic.create({
            data: {
                organizationId: org.id,
                name: "Mehta Skin Clinic",
                slug: "mehta-skin-clinic",
                category: "Dermatology",
                city: "Pune",
                state: "Maharashtra",
                pinCode: "411001",
                defaultMaxTokensPerSession: 500,
            },
        });
        const dental = await tx.clinic.create({
            data: {
                organizationId: org.id,
                name: "Mehta Dental Clinic",
                slug: "mehta-dental-clinic",
                category: "Dental",
                city: "Pune",
                state: "Maharashtra",
                pinCode: "411004",
                defaultMaxTokensPerSession: 500,
            },
        });

        const mehta = await tx.user.create({
            data: {
                name: "Dr. Priya Mehta",
                email: "dr.mehta@clinic.test",
                phone: "+919000000001",
                passwordHash,
            },
        });
        const shah = await tx.user.create({
            data: {
                name: "Dr. Rohan Shah",
                email: "dr.shah@clinic.test",
                phone: "+919000000002",
                passwordHash,
            },
        });
        const riya = await tx.user.create({
            data: {
                name: "Riya Patil",
                email: "riya@clinic.test",
                phone: "+919000000003",
                passwordHash,
            },
        });
        const amit = await tx.user.create({
            data: {
                name: "Amit Joshi",
                email: "amit@clinic.test",
                phone: "+919000000004",
                passwordHash,
            },
        });

        // Owner of the whole organization: can switch between both clinics
        await tx.organizationMember.create({
            data: { userId: mehta.id, organizationId: org.id, role: "OWNER" },
        });

        // Clinic-scoped roles
        await tx.membership.createMany({
            data: [
                { userId: mehta.id, clinicId: skin.id, role: "DOCTOR" },
                { userId: riya.id, clinicId: skin.id, role: "RECEPTIONIST" },
                { userId: shah.id, clinicId: dental.id, role: "DOCTOR" },
                { userId: amit.id, clinicId: dental.id, role: "RECEPTIONIST" },
            ],
        });

        const drMehta = await tx.doctor.create({
            data: {
                clinicId: skin.id,
                userId: mehta.id,
                displayName: "Dr. Priya Mehta",
                specialty: "Dermatology",
                qualification: "MBBS, MD (Dermatology)",
                feePaise: 50000,
                maxTokensPerSession: 400,
                defaultServiceSec: 8 * 60,
            },
        });
        const drShah = await tx.doctor.create({
            data: {
                clinicId: dental.id,
                userId: shah.id,
                displayName: "Dr. Rohan Shah",
                specialty: "Dentistry",
                qualification: "BDS, MDS",
                feePaise: 40000,
                defaultServiceSec: 15 * 60,
            },
        });

        // Weekly schedules (evening shift capped lower to show the per-shift override)
        await tx.doctorSchedule.createMany({
            data: [drMehta, drShah].flatMap((doc) =>
                MON_TO_SAT.flatMap((weekday) => [
                    { clinicId: doc.clinicId, doctorId: doc.id, weekday, ...MORNING },
                    {
                        clinicId: doc.clinicId,
                        doctorId: doc.id,
                        weekday,
                        ...EVENING,
                        maxTokens: 150,
                    },
                ]),
            ),
        });

        await tx.formField.create({
            data: {
                clinicId: skin.id,
                key: "skin_type",
                label: "Skin type",
                type: "SELECT",
                options: ["Normal", "Dry", "Oily", "Combination", "Sensitive"],
                sortOrder: 1,
            },
        });
    });
}

// ── Control plane: billing / usage / metrics / support demo data ─────────────
async function seedPlatformActivity() {
    const org = await prisma.organization.findFirst({
        where: { name: "Mehta Healthcare" },
        include: { subscriptions: true, clinics: true },
    });
    if (!org) return;
    const sub = org.subscriptions[0];
    const monthStart = (y: number, m: number) => new Date(Date.UTC(y, m, 1));

    // Two paid monthly invoices (Rs 900 + 18% GST = Rs 1,062). Same state as us -> CGST + SGST.
    if ((await prisma.platformInvoice.count()) === 0 && sub) {
        const subtotal = sub.pricePaise;
        const gst = Math.round((subtotal * 1800) / 10000);
        for (const [n, y, m] of [
            [1, 2026, 10],
            [2, 2026, 11],
        ] as const) {
            const start = monthStart(y, m);
            await prisma.platformInvoice.create({
                data: {
                    invoiceNumber: `INV-2026-${String(n).padStart(6, "0")}`,
                    organizationId: org.id,
                    subscriptionId: sub.id,
                    planPriceId: sub.planPriceId,
                    periodStart: start,
                    periodEnd: monthStart(y, m + 1),
                    subtotalPaise: subtotal,
                    gstPaise: gst,
                    taxBreakup: { cgst: gst / 2, sgst: gst / 2 },
                    totalPaise: subtotal + gst,
                    status: "PAID",
                    billingName: org.name,
                    billingGstin: org.gstin,
                    billingState: "Maharashtra",
                    dueAt: start,
                    paidAt: new Date(start.getTime() + 2 * 60 * 60 * 1000),
                    gateway: "razorpay",
                    gatewayPaymentId: `pay_demo_${n}`,
                },
            });
        }
    }

    // December usage per clinic: what they used and what it cost us
    if ((await prisma.usageRecord.count()) === 0) {
        const dec = monthStart(2026, 11);
        const perClinic = [
            { tokens: 1320, sms: 410, wa: 880 },
            { tokens: 540, sms: 160, wa: 300 },
        ];
        for (const [i, clinic] of org.clinics.entries()) {
            const u = perClinic[i] ?? perClinic[1];
            await prisma.usageRecord.createMany({
                data: [
                    {
                        organizationId: org.id,
                        clinicId: clinic.id,
                        metric: "TOKENS_ISSUED",
                        periodMonth: dec,
                        quantity: u.tokens,
                    },
                    {
                        organizationId: org.id,
                        clinicId: clinic.id,
                        metric: "SMS_SENT",
                        periodMonth: dec,
                        quantity: u.sms,
                        costPaise: u.sms * 20,
                    },
                    {
                        organizationId: org.id,
                        clinicId: clinic.id,
                        metric: "WHATSAPP_SENT",
                        periodMonth: dec,
                        quantity: u.wa,
                        costPaise: u.wa * 35,
                    },
                ],
            });
        }
    }

    // Last 7 days of platform-wide metrics (what the super admin dashboard reads)
    if ((await prisma.platformDailyMetrics.count()) === 0) {
        const today = new Date(Date.UTC(2026, 11, 22));
        for (let d = 6; d >= 0; d--) {
            const k = 6 - d;
            await prisma.platformDailyMetrics.create({
                data: {
                    date: new Date(today.getTime() - d * DAY_MS),
                    mrrPaise: 4_180_000 + k * 90_000,
                    revenuePaise: k % 3 === 0 ? 212_400 : 106_200,
                    activeOrganizations: 46 + k,
                    trialingOrganizations: 9,
                    newOrganizations: k % 2,
                    churnedOrganizations: k === 3 ? 1 : 0,
                    activeClinics: 71 + k,
                    tokensIssued: 3900 + k * 140,
                    smsSent: 1100 + k * 30,
                    whatsappSent: 2400 + k * 60,
                    messagingCostPaise: 106_000 + k * 2_700,
                },
            });
        }
    }

    // A live, time-limited support grant: Support may look (read-only) at the Skin clinic
    if ((await prisma.supportAccessGrant.count()) === 0) {
        const support = await prisma.platformUser.findUnique({
            where: { email: "support@platform.test" },
        });
        const admin = await prisma.platformUser.findUnique({
            where: { email: "superadmin@platform.test" },
        });
        const skin = org.clinics.find((c) => c.slug === "mehta-skin-clinic");
        if (support && skin) {
            await prisma.supportAccessGrant.create({
                data: {
                    platformUserId: support.id,
                    grantedById: admin?.id,
                    organizationId: org.id,
                    clinicId: skin.id,
                    scope: "READ_ONLY",
                    reason: "Ticket #812: queue stuck on token 14",
                    expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
                },
            });
        }
    }
}
