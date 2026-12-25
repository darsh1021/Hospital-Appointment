import type { Patient, Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import { errors } from "../../utils/errors.js";
import { maskPhone, normalizeIndianMobile } from "../../utils/phone.js";
import { fromDbDate, toDbDate } from "../../utils/time.js";
import { listTokenViews } from "../bookings/booking.engine.js";
import { historyWindow } from "../bookings/history.js";
import { type FieldDef, checkAnswers } from "../form-fields/form-fields.rules.js";
import { activeFieldDefs } from "../form-fields/form-fields.service.js";

/**
 * Patients of a clinic. One phone (PatientAccount) can hold several family members, each a
 * Patient row per clinic. Answers to the clinic's custom form fields live in Patient.customData.
 */

type Db = Prisma.TransactionClient | typeof prisma;

/** A phone account may keep at most this many family profiles at one clinic. */
export const MAX_PROFILES_PER_CLINIC = 8;

export type NewProfile = { name: string; gender?: "MALE" | "FEMALE" | "OTHER"; dob?: string };
export type ProfileChoice = { patientId: string } | NewProfile;
export type Answers = Record<string, unknown> | undefined;

export const toPatientView = (
    p: Patient & { account?: { phone: string } | null },
    opts: { maskPhone?: boolean } = {},
) => ({
    id: p.id,
    name: p.name,
    gender: p.gender,
    dob: p.dob ? fromDbDate(p.dob) : null,
    fileNumber: p.fileNumber,
    phone: p.account ? (opts.maskPhone ? maskPhone(p.account.phone) : p.account.phone) : null,
    answers: p.customData,
});

/**
 * Check form answers. New profiles must answer every required field; existing profiles are
 * checked on their saved answers plus the new ones (so a field made required later is asked
 * once). Answers to fields that were since hidden are kept, never dropped.
 */
const mergeAnswers = (fields: FieldDef[], saved: Prisma.JsonValue | null, answers: Answers) => {
    const base =
        saved && typeof saved === "object" && !Array.isArray(saved)
            ? (saved as Record<string, unknown>)
            : {};
    const { value, problems } = checkAnswers(fields, { ...base, ...(answers ?? {}) });
    if (Object.keys(problems).length) {
        throw errors.validation(
            Object.fromEntries(Object.entries(problems).map(([k, v]) => [`answers.${k}`, v])),
        );
    }
    return { ...base, ...value } as Prisma.InputJsonValue;
};

const newProfileData = (p: NewProfile) => ({
    name: p.name,
    gender: p.gender ?? null,
    dob: p.dob ? toDbDate(p.dob) : null,
});

/** Online booking: the patient picks one of their profiles at this clinic, or adds a new one. */
export const resolveForAccount = async (
    db: Db,
    clinicId: string,
    accountId: string,
    choice: ProfileChoice,
    answers: Answers,
) => {
    const fields = await activeFieldDefs(clinicId);
    if ("patientId" in choice) {
        const p = await db.patient.findFirst({
            where: { id: choice.patientId, clinicId, accountId, deletedAt: null },
        });
        if (!p) throw errors.notFound("Patient profile");
        const customData = mergeAnswers(fields, p.customData, answers);
        return db.patient.update({ where: { id: p.id }, data: { customData } });
    }
    const same = await findSameName(db, clinicId, accountId, choice.name);
    if (same) {
        const customData = mergeAnswers(fields, same.customData, answers);
        return db.patient.update({ where: { id: same.id }, data: { customData } });
    }
    const count = await db.patient.count({ where: { clinicId, accountId, deletedAt: null } });
    if (count >= MAX_PROFILES_PER_CLINIC) {
        throw errors.conflict(
            `You can keep up to ${MAX_PROFILES_PER_CLINIC} family members at one clinic.`,
        );
    }
    return db.patient.create({
        data: {
            clinicId,
            accountId,
            ...newProfileData(choice),
            customData: mergeAnswers(fields, null, answers),
        },
    });
};

export type DeskPatient =
    { patientId: string; phone?: string } | (NewProfile & { phone: string; fileNumber?: string });

/** Find or create the account for a mobile number (unverified until the patient logs in with OTP). */
const accountForPhone = async (db: Db, raw: string) => {
    const phone = normalizeIndianMobile(raw);
    if (!phone)
        throw errors.validation({
            "patient.phone": "Enter a valid 10-digit Indian mobile number.",
        });
    return db.patientAccount.upsert({ where: { phone }, create: { phone }, update: {} });
};

/** The same name on the same mobile number is the same person (case and spacing ignored). */
const findSameName = (db: Db, clinicId: string, accountId: string, name: string) =>
    db.patient.findFirst({
        where: {
            clinicId,
            accountId,
            deletedAt: null,
            name: { equals: name.trim(), mode: "insensitive" },
        },
    });

/**
 * Reception desk: an existing patient, or a new one. A mobile number is REQUIRED (walk-ins too):
 * it links the token to the patient's account, so they can follow the queue after logging in
 * with OTP, and it counts toward the clinic's tokens-per-phone limit. An existing patient who has
 * no number on file yet (older records) gets it added now. The same name on the same number
 * reuses that patient instead of creating a duplicate.
 */
export const resolveForDesk = async (
    db: Db,
    clinicId: string,
    input: DeskPatient,
    answers: Answers,
) => {
    const fields = await activeFieldDefs(clinicId);

    if ("patientId" in input) {
        const p = await db.patient.findFirst({
            where: { id: input.patientId, clinicId, deletedAt: null },
        });
        if (!p) throw errors.notFound("Patient");
        let accountId = p.accountId;
        if (!accountId) {
            if (!input.phone) {
                throw errors.validation({
                    "patient.phone": "This patient has no mobile number on file. Add it to book.",
                });
            }
            accountId = (await accountForPhone(db, input.phone)).id;
        }
        return db.patient.update({
            where: { id: p.id },
            data: { accountId, customData: mergeAnswers(fields, p.customData, answers) },
        });
    }

    const account = await accountForPhone(db, input.phone);
    const same = await findSameName(db, clinicId, account.id, input.name);
    if (same) {
        return db.patient.update({
            where: { id: same.id },
            data: { customData: mergeAnswers(fields, same.customData, answers) },
        });
    }
    return db.patient.create({
        data: {
            clinicId,
            accountId: account.id,
            ...newProfileData(input),
            fileNumber: input.fileNumber ?? null,
            customData: mergeAnswers(fields, null, answers),
        },
    });
};

/** Reception search: by name, phone digits or file number. Most recent visitors first. */
export const searchPatients = async (clinicId: string, q: string, limit = 20) => {
    const digits = q.replace(/\D/g, "");
    const or: Prisma.PatientWhereInput[] = [
        { name: { contains: q, mode: "insensitive" } },
        { fileNumber: { equals: q, mode: "insensitive" } },
    ];
    if (digits.length >= 4) or.push({ account: { phone: { contains: digits.slice(-10) } } });

    const patients = await prisma.patient.findMany({
        where: { clinicId, deletedAt: null, OR: or },
        include: {
            account: { select: { phone: true } },
            tokens: { orderBy: { bookedAt: "desc" }, take: 1, select: { bookedAt: true } },
        },
        orderBy: { updatedAt: "desc" },
        take: limit,
    });
    return {
        patients: patients.map((p) => ({
            ...toPatientView(p),
            lastVisitAt: p.tokens[0]?.bookedAt ?? null,
        })),
    };
};

/** One patient: profile, form answers and every visit (token) at this clinic. */
export const getPatientWithVisits = async (clinicId: string, patientId: string) => {
    const patient = await prisma.patient.findFirst({
        where: { id: patientId, clinicId, deletedAt: null },
        include: { account: { select: { phone: true } } },
    });
    if (!patient) throw errors.notFound("Patient");
    // Only visits inside the owner's dashboard history window (older ones stay in the database)
    const w = await historyWindow(clinicId);
    const visits = await listTokenViews({
        patientId,
        clinicId,
        session: { date: { gte: toDbDate(w.earliest) } },
    });
    return { patient: toPatientView(patient), visits, historyDays: w.days };
};
