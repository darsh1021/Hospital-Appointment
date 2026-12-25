import type {
    Doctor,
    DoctorSchedule,
    Prisma,
    ScheduleException,
} from "../../../generated/prisma/client.js";
import { prisma } from "../../config/db.js";
import type { ClinicAccess } from "../../middleware/clinicAccess.js";
import { errors } from "../../utils/errors.js";
import { formatINR } from "../../utils/money.js";
import { shiftView, toShifts } from "../../utils/shifts.js";
import {
    addDays,
    diffDays,
    fromDbDate,
    hhmmToMinutes,
    localDate,
    minutesToHHMM,
    toDbDate,
} from "../../utils/time.js";
import { type Actor, recordAudit } from "../audit/audit.service.js";
import type {
    AddExceptionInput,
    ListExceptionsInput,
    ReplaceScheduleInput,
    UpdateDoctorInput,
} from "./doctors.validation.js";

/**
 * Doctors of one clinic: profile and fee, token cap, the weekly OPD schedule patients book
 * into, and leave days / custom hours. Doctor profiles are created when the admin adds someone
 * with the DOCTOR role (staff module). Changes here are admin-only.
 *
 * Token cap for a session = shift cap ?? doctor cap ?? clinic default ?? no cap (decided when
 * the day's session is created, so changing it never alters a session already running).
 */

const toDoctorView = (d: Doctor) => ({
    id: d.id,
    userId: d.userId,
    displayName: d.displayName,
    specialty: d.specialty,
    qualification: d.qualification,
    registrationNumber: d.registrationNumber,
    feePaise: d.feePaise,
    fee: formatINR(d.feePaise),
    maxTokensPerSession: d.maxTokensPerSession,
    defaultConsultMinutes: Math.round(d.defaultServiceSec / 60),
    bio: d.bio,
    photoUrl: d.photoUrl,
    isActive: d.isActive,
});

const toShiftView = (s: DoctorSchedule) =>
    shiftView({
        id: s.id,
        weekday: s.weekday,
        startMinute: s.startMinute,
        endMinute: s.endMinute,
        label: s.label,
        maxTokens: s.maxTokens,
        feePaise: s.feePaiseOverride,
    });

const toExceptionView = (e: ScheduleException) => ({
    id: e.id,
    date: fromDbDate(e.date),
    type: e.type,
    start: e.startMinute === null ? null : minutesToHHMM(e.startMinute),
    end: e.endMinute === null ? null : minutesToHHMM(e.endMinute),
    reason: e.reason,
});

/** The doctor must belong to the caller's clinic (404 otherwise: never leak other clinics). */
const loadDoctor = async (a: ClinicAccess, doctorId: string) => {
    const doctor = await prisma.doctor.findFirst({ where: { id: doctorId, clinicId: a.clinicId } });
    if (!doctor) throw errors.notFound("Doctor");
    return doctor;
};

const activeShifts = (doctorIds: string[]) =>
    prisma.doctorSchedule.findMany({
        where: { doctorId: { in: doctorIds }, isActive: true },
        orderBy: [{ weekday: "asc" }, { startMinute: "asc" }],
    });

const audit = (
    a: ClinicAccess,
    actor: Actor,
    action: string,
    entityId: string,
    diff?: Prisma.InputJsonValue,
) =>
    recordAudit({
        clinicId: a.clinicId,
        actorUserId: actor.userId,
        action,
        entityType: "Doctor",
        entityId,
        diff,
        ip: actor.ip,
    });

// ── Reading ──────────────────────────────────────────────────────────────────

/** Doctors of the clinic with their weekly OPD schedule. Only admins may include inactive ones. */
export const listDoctors = async (a: ClinicAccess, includeInactive: boolean) => {
    const doctors = await prisma.doctor.findMany({
        where: {
            clinicId: a.clinicId,
            ...(includeInactive && a.roles.includes("ADMIN") ? {} : { isActive: true }),
        },
        orderBy: { displayName: "asc" },
    });
    const shifts = await activeShifts(doctors.map((d) => d.id));
    return {
        doctors: doctors.map((d) => ({
            ...toDoctorView(d),
            schedule: shifts.filter((s) => s.doctorId === d.id).map(toShiftView),
        })),
    };
};

export const getDoctor = async (a: ClinicAccess, doctorId: string, clinicTimezone: string) => {
    const doctor = await loadDoctor(a, doctorId);
    const [shifts, upcoming] = await Promise.all([
        activeShifts([doctor.id]),
        listExceptions(a, doctorId, {}, clinicTimezone),
    ]);
    return { doctor: { ...toDoctorView(doctor), schedule: shifts.map(toShiftView) }, ...upcoming };
};

// ── Profile ──────────────────────────────────────────────────────────────────

export const updateDoctor = async (
    a: ClinicAccess,
    actor: Actor,
    doctorId: string,
    input: UpdateDoctorInput,
) => {
    await loadDoctor(a, doctorId);
    const { defaultConsultMinutes, ...rest } = input;
    const data: Prisma.DoctorUpdateInput = { ...rest };
    if (defaultConsultMinutes !== undefined) data.defaultServiceSec = defaultConsultMinutes * 60;

    const doctor = await prisma.doctor.update({ where: { id: doctorId }, data });
    await audit(a, actor, "doctor.update", doctorId, input as Prisma.InputJsonValue);
    return { doctor: toDoctorView(doctor) };
};

// ── Weekly OPD schedule ──────────────────────────────────────────────────────

export const getSchedule = async (a: ClinicAccess, doctorId: string) => {
    await loadDoctor(a, doctorId);
    return { schedule: (await activeShifts([doctorId])).map(toShiftView) };
};

/**
 * Replace the doctor's whole week. Old shifts are switched off, not deleted: sessions that were
 * already created from them (today's queue, history) keep pointing at them.
 */
export const replaceSchedule = async (
    a: ClinicAccess,
    actor: Actor,
    doctorId: string,
    input: ReplaceScheduleInput,
) => {
    await loadDoctor(a, doctorId);
    const shifts = toShifts(input.shifts);

    await prisma.$transaction(async (tx) => {
        await tx.doctorSchedule.updateMany({
            where: { doctorId, isActive: true },
            data: { isActive: false },
        });
        if (shifts.length) {
            await tx.doctorSchedule.createMany({
                data: shifts.map((s) => ({
                    clinicId: a.clinicId,
                    doctorId,
                    weekday: s.weekday,
                    startMinute: s.startMinute,
                    endMinute: s.endMinute,
                    label: s.label ?? null,
                    maxTokens: s.maxTokens ?? null,
                    feePaiseOverride: s.feePaise ?? null,
                })),
            });
        }
    });

    await audit(a, actor, "doctor.schedule.replace", doctorId, {
        shifts: input.shifts,
    } as Prisma.InputJsonValue);
    return getSchedule(a, doctorId);
};

// ── Leave days / custom hours ────────────────────────────────────────────────

/** Leave days and custom hours between from…to (default: today … 90 days ahead, clinic time). */
export const listExceptions = async (
    a: ClinicAccess,
    doctorId: string,
    q: ListExceptionsInput,
    clinicTimezone: string,
) => {
    await loadDoctor(a, doctorId);
    const today = localDate(new Date(), clinicTimezone);
    const from = q.from ?? today;
    const to = q.to ?? addDays(from, 90);
    if (diffDays(from, to) < 0) throw errors.validation({ to: "'to' must be on or after 'from'" });
    if (diffDays(from, to) > 366)
        throw errors.validation({ to: "Ask for at most one year at a time" });

    const rows = await prisma.scheduleException.findMany({
        where: { doctorId, date: { gte: toDbDate(from), lte: toDbDate(to) } },
        orderBy: { date: "asc" },
    });
    return { from, to, exceptions: rows.map(toExceptionView) };
};

/**
 * Mark a leave day (CLOSED) or different hours (CUSTOM_HOURS) for one date.
 * Refused if patients have already booked tokens for that day: they must be informed and
 * cancelled first (handled by the booking module), so nobody turns up to a closed clinic.
 */
export const addException = async (
    a: ClinicAccess,
    actor: Actor,
    doctorId: string,
    input: AddExceptionInput,
    clinicTimezone: string,
) => {
    await loadDoctor(a, doctorId);
    const today = localDate(new Date(), clinicTimezone);
    const ahead = diffDays(today, input.date);
    if (ahead < 0) throw errors.validation({ date: "That date has already passed." });
    if (ahead > 365) throw errors.validation({ date: "Plan at most one year ahead." });

    const date = toDbDate(input.date);
    const existing = await prisma.scheduleException.findFirst({ where: { doctorId, date } });
    if (existing) {
        throw errors.conflict(
            "This day already has a leave / custom-hours entry. Delete it first.",
            {
                exceptionId: existing.id,
            },
        );
    }

    const booked = await prisma.queueSession.findMany({
        where: { doctorId, date, status: { not: "CLOSED" }, nextTokenNumber: { gt: 1 } },
        select: { nextTokenNumber: true },
    });
    const bookedTokens = booked.reduce((n, s) => n + s.nextTokenNumber - 1, 0);
    if (bookedTokens > 0) {
        throw errors.conflict(
            `${bookedTokens} token(s) are already booked for this day. Cancel them first.`,
            {
                bookedTokens,
            },
        );
    }

    const exception = await prisma.scheduleException.create({
        data: {
            clinicId: a.clinicId,
            doctorId,
            date,
            type: input.type,
            startMinute: input.start ? hhmmToMinutes(input.start) : null,
            endMinute: input.end ? hhmmToMinutes(input.end) : null,
            reason: input.reason ?? null,
        },
    });
    await audit(a, actor, "doctor.exception.add", doctorId, input as Prisma.InputJsonValue);
    return { exception: toExceptionView(exception) };
};

export const deleteException = async (
    a: ClinicAccess,
    actor: Actor,
    doctorId: string,
    exceptionId: string,
) => {
    await loadDoctor(a, doctorId);
    const { count } = await prisma.scheduleException.deleteMany({
        where: { id: exceptionId, doctorId },
    });
    if (count === 0) throw errors.notFound("Leave / custom-hours entry");
    await audit(a, actor, "doctor.exception.delete", doctorId, { exceptionId });
};
