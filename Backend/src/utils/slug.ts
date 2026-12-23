/**
 * URL slugs for clinics' public pages: "Mehta Skin Clinic" → "mehta-skin-clinic" → /c/mehta-skin-clinic
 */

const MAX_LEN = 60;

/** Paths the app itself uses; a clinic may not take these as its slug. */
export const RESERVED_SLUGS = new Set([
    "admin",
    "api",
    "app",
    "auth",
    "login",
    "logout",
    "signup",
    "register",
    "track",
    "book",
    "dashboard",
    "settings",
    "pricing",
    "about",
    "contact",
    "help",
    "support",
    "static",
    "assets",
    "c",
]);

/** "Dr. Mehta's Skin & Hair Clinic!" → "dr-mehtas-skin-hair-clinic". */
export const slugify = (input: string): string =>
    input
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "") // strip accents
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/&/g, " and ")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, MAX_LEN)
        .replace(/-+$/g, "");

export const isValidSlug = (s: string): boolean =>
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) &&
    s.length >= 3 &&
    s.length <= MAX_LEN &&
    !RESERVED_SLUGS.has(s);

/**
 * First free slug: "mehta-skin-clinic", then "-2", "-3"…
 * `isTaken` is usually a DB lookup: (s) => prisma.clinic.count({ where: { slug: s } }).then(n => n > 0)
 */
export const uniqueSlug = async (
    name: string,
    isTaken: (slug: string) => Promise<boolean>,
): Promise<string> => {
    let base = slugify(name);
    if (base.length < 3 || RESERVED_SLUGS.has(base)) base = `clinic-${base}`.replace(/-+$/, "");
    for (let n = 1; n < 1000; n++) {
        const suffix = n === 1 ? "" : `-${n}`;
        const candidate = `${base.slice(0, MAX_LEN - suffix.length).replace(/-+$/, "")}${suffix}`;
        if (!(await isTaken(candidate))) return candidate;
    }
    throw new Error(`Could not find a free slug for "${name}"`);
};
