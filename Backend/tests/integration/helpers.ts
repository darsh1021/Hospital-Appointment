import { prisma } from "../../src/config/db.js";
import { FEATURES } from "../../src/modules/entitlements/entitlements.rules.js";
import { hashPassword } from "../../src/utils/crypto.js";

export const FEATURE_KEYS = Object.values(FEATURES);

export { prisma };

/** Empty every table (keeps the migration history). Guarded: only ever on a *_test database. */
export const resetDatabase = async () => {
    const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    if (!db.endsWith("_test"))
        throw new Error(`resetDatabase refused: ${db} is not a test database`);
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    if (tables.length) {
        await prisma.$executeRawUnsafe(
            `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`,
        );
    }
};

export const PASSWORD = "DevPassword@123";

/**
 * Small version of the seed's story: Mehta Healthcare, two clinics, an owner who is also a doctor
 * at the skin clinic, a receptionist at each clinic, a dental doctor, and our platform staff.
 */
export const seedFixture = async () => {
    const passwordHash = await hashPassword(PASSWORD);
    // resetDatabase empties the Feature catalogue too: load it like the migration does
    await prisma.feature.createMany({
        data: FEATURE_KEYS.map((key, i) => ({
            key,
            name: key.replace(/_/g, " ").toLowerCase(),
            sortOrder: i,
        })),
    });
    const plan = await prisma.plan.create({
        data: {
            code: "clinic-2",
            name: "Two clinics",
            maxClinics: 2,
            maxDoctors: 10,
            featureKeys: [...FEATURE_KEYS],
        },
    });
    const price = await prisma.planPrice.create({
        data: { planId: plan.id, interval: "MONTHLY", amountPaise: 90000 },
    });
    const org = await prisma.organization.create({ data: { name: "Mehta Healthcare" } });
    const now = new Date();
    await prisma.subscription.create({
        data: {
            organizationId: org.id,
            planId: plan.id,
            planPriceId: price.id,
            pricePaise: 90000,
            status: "ACTIVE",
            currentPeriodStart: now,
            currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000),
        },
    });
    const skin = await prisma.clinic.create({
        data: {
            organizationId: org.id,
            name: "Mehta Skin Clinic",
            slug: "mehta-skin-clinic",
            maxTokensPerPhonePerDay: null,
        },
    });
    const dental = await prisma.clinic.create({
        data: {
            organizationId: org.id,
            name: "Mehta Dental Clinic",
            slug: "mehta-dental-clinic",
            maxTokensPerPhonePerDay: null,
        },
    });

    const user = (name: string, email: string, phone: string) =>
        prisma.user.create({ data: { name, email, phone, passwordHash } });
    const mehta = await user("Dr. Priya Mehta", "dr.mehta@clinic.test", "+919000000001");
    const shah = await user("Dr. Rohan Shah", "dr.shah@clinic.test", "+919000000002");
    const riya = await user("Riya Patil", "riya@clinic.test", "+919000000003");

    await prisma.organizationMember.create({
        data: { userId: mehta.id, organizationId: org.id, role: "OWNER" },
    });
    await prisma.membership.createMany({
        data: [
            { userId: mehta.id, clinicId: skin.id, role: "DOCTOR" },
            { userId: shah.id, clinicId: dental.id, role: "DOCTOR" },
            { userId: riya.id, clinicId: skin.id, role: "RECEPTIONIST" },
        ],
    });
    const mehtaDoctor = await prisma.doctor.create({
        data: {
            clinicId: skin.id,
            userId: mehta.id,
            displayName: "Dr. Priya Mehta",
            specialty: "Dermatology",
        },
    });

    const platformUser = (
        name: string,
        email: string,
        role: "SUPER_ADMIN" | "FINANCE" | "SUPPORT",
    ) => prisma.platformUser.create({ data: { name, email, role, passwordHash } });
    const superAdmin = await platformUser(
        "Platform Admin",
        "superadmin@platform.test",
        "SUPER_ADMIN",
    );
    const support = await platformUser("Support Desk", "support@platform.test", "SUPPORT");

    return { org, skin, dental, mehta, shah, riya, mehtaDoctor, superAdmin, support };
};

/** Cookie header value from a response's Set-Cookie headers (name=value pairs only). */
export const cookiesFrom = (headers: Headers): string =>
    headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .filter((c) => !c.endsWith("="))
        .join("; ");
