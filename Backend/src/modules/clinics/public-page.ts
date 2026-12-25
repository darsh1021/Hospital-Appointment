import type { Prisma } from "../../../generated/prisma/client.js";
import { errors } from "../../utils/errors.js";
import { normalizeIndianMobile } from "../../utils/phone.js";
import { PublicPage, type PublicPageInput } from "./clinics.validation.js";

/**
 * The clinic's public page text (Clinic.publicProfile, one JSON column). Text only: tagline,
 * about, brand colour, facilities, languages, map link and social links. Images, extra pages and
 * reviews are deliberately out of scope (a full website builder is a separate product).
 */

const SOCIAL_KEYS = [
    "website",
    "instagram",
    "facebook",
    "youtube",
    "x",
    "linkedin",
    "whatsapp",
] as const;
type SocialKey = (typeof SOCIAL_KEYS)[number];
type Stored = PublicPageInput;

/** Read what's stored, dropping anything that no longer passes the rules (never throws). */
const readStored = (raw: unknown): Stored => {
    const obj =
        raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
    const out: Record<string, unknown> = {};
    // Key by key, so one bad old value doesn't hide the rest.
    for (const [key, value] of Object.entries(obj)) {
        const one = PublicPage.safeParse({ [key]: value });
        if (one.success) Object.assign(out, one.data);
    }
    return out as Stored;
};

/** The page in a fixed shape: every field present (null / [] when not set). */
export const publicPageView = (raw: unknown) => {
    const p = readStored(raw);
    const social = Object.fromEntries(SOCIAL_KEYS.map((k) => [k, p.social?.[k] ?? null])) as Record<
        SocialKey,
        string | null
    >;
    return {
        tagline: p.tagline ?? null,
        about: p.about ?? null,
        brandColor: p.brandColor ?? null,
        facilities: p.facilities ?? [],
        languages: p.languages ?? [],
        mapUrl: p.mapUrl ?? null,
        social,
        /** Ready-made "Chat on WhatsApp" link, when a number is set. */
        whatsappUrl: social.whatsapp ? `https://wa.me/${social.whatsapp.replace(/^\+/, "")}` : null,
    };
};
export type PublicPageView = ReturnType<typeof publicPageView>;

/**
 * Apply an edit: a field left out stays, null clears it, a list replaces the old list ([] clears),
 * social links change one by one.
 */
export const mergePublicPage = (raw: unknown, input: PublicPageInput): Prisma.InputJsonObject => {
    const next: Record<string, unknown> = { ...readStored(raw) };
    for (const key of [
        "tagline",
        "about",
        "brandColor",
        "facilities",
        "languages",
        "mapUrl",
    ] as const) {
        const value = input[key];
        if (value === undefined) continue;
        if (value === null || (Array.isArray(value) && value.length === 0) || value === "")
            delete next[key];
        else next[key] = value;
    }
    if (input.social) {
        const social: Record<string, string> = {
            ...(next.social as Record<string, string> | undefined),
        };
        for (const key of SOCIAL_KEYS) {
            let value = input.social[key];
            if (value === undefined) continue;
            if (value === null || value === "") {
                delete social[key];
                continue;
            }
            if (key === "whatsapp") {
                const phone = normalizeIndianMobile(value);
                if (!phone)
                    throw errors.validation({
                        "page.social.whatsapp": "Enter a valid 10-digit Indian mobile number.",
                    });
                value = phone;
            }
            social[key] = value;
        }
        if (Object.keys(social).length) next.social = social;
        else delete next.social;
    }
    return next as Prisma.InputJsonObject;
};
