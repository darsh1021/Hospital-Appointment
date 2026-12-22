import { prisma } from "../config/db.js";
import bcrypt from "bcryptjs";

/**
 * Development seed for schema v1 (see docs/DATABASE_DESIGN.md).
 *
 * Creates:
 *   Plans         clinic-1 (Rs 500, 1 clinic), clinic-2 (Rs 900, 2 clinics)
 *   Platform      superadmin@platform.test (isPlatformAdmin)
 *   Organization  "Mehta Healthcare" on plan clinic-2
 *     Owner       dr.mehta@clinic.test: OWNER of the org + DOCTOR at the Skin clinic
 *     Clinic 1    Mehta Skin Clinic: receptionist riya@clinic.test
 *     Clinic 2    Mehta Dental Clinic: doctor dr.shah@clinic.test, receptionist amit@clinic.test
 *   Schedules     Mon–Sat, morning 10:00–13:00 and evening 17:00–21:00
 *
 * Every staff login uses DEV_SEED_PASSWORD (default below). Dev only: never runs in production.
 */
const DEV_PASSWORD = process.env.DEV_SEED_PASSWORD ?? "DevPassword@123";

const MORNING = { startMinute: 10 * 60, endMinute: 13 * 60, label: "Morning OPD" };
const EVENING = { startMinute: 17 * 60, endMinute: 21 * 60, label: "Evening OPD" };
const MON_TO_SAT = [1, 2, 3, 4, 5, 6];

export const seedData = async () => {
    if (process.env.NODE_ENV === "production") return;

    if ((await prisma.plan.count()) > 0) {
        console.log("Seed: data already present, skipping.");
        return;
    }

    console.log("Seed: empty database, seeding development data...");
    const passwordHash = await bcrypt.hash(DEV_PASSWORD, 10);

    await prisma.$transaction(async (tx) => {
        // ── Plans ───────────────────────────────────────────────────────────
        await tx.plan.create({
            data: { code: "clinic-1", name: "Single clinic", priceMonthlyPaise: 50000, maxClinics: 1 },
        });
        const twoClinicPlan = await tx.plan.create({
            data: { code: "clinic-2", name: "Two clinics", priceMonthlyPaise: 90000, maxClinics: 2 },
        });

        // ── Platform owner (us) ─────────────────────────────────────────────
        await tx.user.create({
            data: { name: "Platform Admin", email: "superadmin@platform.test", passwordHash, isPlatformAdmin: true },
        });

        // ── Organization + subscription ─────────────────────────────────────
        const org = await tx.organization.create({ data: { name: "Mehta Healthcare" } });
        const now = new Date();
        await tx.subscription.create({
            data: {
                organizationId: org.id,
                planId: twoClinicPlan.id,
                status: "ACTIVE",
                currentPeriodStart: now,
                currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
            },
        });

        // ── Clinics ─────────────────────────────────────────────────────────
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

        // ── People ──────────────────────────────────────────────────────────
        const mehta = await tx.user.create({
            data: { name: "Dr. Priya Mehta", email: "dr.mehta@clinic.test", phone: "+919000000001", passwordHash },
        });
        const shah = await tx.user.create({
            data: { name: "Dr. Rohan Shah", email: "dr.shah@clinic.test", phone: "+919000000002", passwordHash },
        });
        const riya = await tx.user.create({
            data: { name: "Riya Patil", email: "riya@clinic.test", phone: "+919000000003", passwordHash },
        });
        const amit = await tx.user.create({
            data: { name: "Amit Joshi", email: "amit@clinic.test", phone: "+919000000004", passwordHash },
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

        // ── Doctor profiles ─────────────────────────────────────────────────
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

        // ── Weekly schedules (evening shift capped lower to show per-shift override) ──
        const schedules = [drMehta, drShah].flatMap((doc) =>
            MON_TO_SAT.flatMap((weekday) => [
                { clinicId: doc.clinicId, doctorId: doc.id, weekday, ...MORNING },
                { clinicId: doc.clinicId, doctorId: doc.id, weekday, ...EVENING, maxTokens: 150 },
            ])
        );
        await tx.doctorSchedule.createMany({ data: schedules });

        // ── Example custom registration field ───────────────────────────────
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

    console.log("Seed: done. Staff logins use DEV_SEED_PASSWORD (see seed.ts).");
};
