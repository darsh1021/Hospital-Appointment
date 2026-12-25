import { z } from "zod";
import { isValidTimezone } from "../../utils/time.js";

/** Request bodies for clinic details and settings. */

const hhmm = z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM, e.g. 00:00 or 06:30");

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Contact + address fields, shared by "create" and "update". */
const ClinicDetails = {
    category: optionalText(60),
    phone: optionalText(25),
    email: z
        .string()
        .trim()
        .toLowerCase()
        .email("Enter a valid email")
        .max(254)
        .nullable()
        .optional(),
    addressLine: optionalText(200),
    city: optionalText(80),
    state: optionalText(80),
    pinCode: z
        .string()
        .trim()
        .regex(/^\d{6}$/, "PIN code must be 6 digits")
        .nullable()
        .optional(),
    timezone: z
        .string()
        .trim()
        .refine(isValidTimezone, "Unknown time zone (use e.g. Asia/Kolkata)")
        .optional(),
};

/** Booking rules the clinic admin controls. */
const BookingRules = {
    /** When booking for a day opens, local time. "00:00" = midnight. */
    bookingOpensAt: hhmm.optional(),
    /** 0 = same day only; 1 = can also book tomorrow, … (up to what the plan allows). */
    advanceBookingDays: z.number().int().min(0).max(365).optional(),
    /** How many past days of tokens the dashboards show (organization owner only). */
    dashboardHistoryDays: z.number().int().min(1).max(3650).optional(),
    /** Can anyone with the tracking link see the live queue (numbers only)? false = login only. (owner only) */
    publicTrackingEnabled: z.boolean().optional(),
    /** Live tokens one mobile number may hold here per day, all family members together. null = no limit. (owner only) */
    maxTokensPerPhonePerDay: z.number().int().min(1).max(50).nullable().optional(),
    /** Close a forgotten session this many minutes after its planned end. null = never. (owner only) */
    autoCloseAfterMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    /** Patients can't cancel online from this many minutes before their session starts. null = no cutoff. (owner only) */
    cancellationCutoffMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    /** Booking asks for the patient's gender / age. */
    requirePatientGender: z.boolean().optional(),
    requirePatientAge: z.boolean().optional(),
    /** Default token cap per doctor session (doctor / shift settings can override). null = no cap. */
    defaultMaxTokensPerSession: z.number().int().min(1).max(2000).nullable().optional(),
};

// ── Public page (text only) ──────────────────────────────────────────────────

/** A web link that must be http(s) (never javascript: or data:), optionally on given sites. */
const webLink = (hosts?: string[], label = "link") =>
    z
        .string()
        .trim()
        .max(300)
        .url(`Enter a full ${label}, starting with https://`)
        .refine((v) => /^https?:$/.test(new URL(v).protocol), "Only http(s) links are allowed")
        .refine(
            (v) => {
                if (!hosts) return true;
                const host = new URL(v).hostname.toLowerCase();
                return hosts.some((h) => host === h || host.endsWith(`.${h}`));
            },
            { message: `This doesn't look like a ${label}` },
        );

const textList = (maxItems: number, maxLen: number) =>
    z
        .array(z.string().trim().min(1).max(maxLen))
        .max(maxItems, `At most ${maxItems} items`)
        .transform((list) => [...new Set(list)]);

/** Social accounts. Each is optional; null removes it. */
export const SocialLinks = z
    .object({
        website: webLink(undefined, "website link").nullable(),
        instagram: webLink(["instagram.com"], "Instagram link").nullable(),
        facebook: webLink(["facebook.com", "fb.com"], "Facebook link").nullable(),
        youtube: webLink(["youtube.com", "youtu.be"], "YouTube link").nullable(),
        x: webLink(["x.com", "twitter.com"], "X (Twitter) link").nullable(),
        linkedin: webLink(["linkedin.com"], "LinkedIn link").nullable(),
        /** WhatsApp number for the "Chat on WhatsApp" button (Indian mobile, normalised by the service). */
        whatsapp: z.string().trim().max(25).nullable(),
    })
    .partial()
    .strict();

/**
 * Text the owner writes for the clinic's single public page. Every field is optional:
 * leave it out to keep it, send null to clear it. No images by design.
 */
export const PublicPage = z
    .object({
        /** One line under the clinic name, e.g. "Skin, hair and nail care since 2010". */
        tagline: z.string().trim().max(120).nullable(),
        /** A few sentences about the clinic (plain text; line breaks kept). */
        about: z.string().trim().max(1500).nullable(),
        /** Accent colour for the page and buttons, "#RRGGBB". */
        brandColor: z
            .string()
            .trim()
            .regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #0E7C86")
            .transform((v) => v.toUpperCase())
            .nullable(),
        /** e.g. ["Parking", "Wheelchair access", "AC waiting room", "Pharmacy"] */
        facilities: textList(20, 60),
        /** Languages spoken, e.g. ["English", "Hindi", "Marathi"] */
        languages: textList(10, 30),
        /** "Get directions" link: Google Maps share link of the clinic. */
        mapUrl: webLink(
            ["google.com", "goo.gl", "maps.app.goo.gl", "g.page", "maps.apple.com"],
            "Google Maps link",
        ).nullable(),
        social: SocialLinks,
    })
    .partial()
    .strict();
export type PublicPageInput = z.infer<typeof PublicPage>;

export const CreateClinicBody = z.object({
    name: z.string().trim().min(2, "Enter the clinic name").max(120),
    ...ClinicDetails,
    ...BookingRules,
});
export type CreateClinicInput = z.infer<typeof CreateClinicBody>;

export const UpdateClinicBody = z
    .object({
        name: z.string().trim().min(2).max(120).optional(),
        /** The public page address: /c/<slug>. Lowercase letters, digits and dashes. */
        slug: z.string().trim().toLowerCase().min(3).max(60).optional(),
        ...ClinicDetails,
        ...BookingRules,
        /** Text for the public page; only the fields sent change. */
        page: PublicPage.optional(),
    })
    .refine((b) => Object.values(b).some((v) => v !== undefined), {
        message: "Nothing to change",
        path: ["name"],
    });
export type UpdateClinicInput = z.infer<typeof UpdateClinicBody>;
