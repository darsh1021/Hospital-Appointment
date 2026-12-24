/**
 * Money is ALWAYS an integer number of paise in code and in the database (Rs 500 = 50000).
 * Never do arithmetic on rupee floats: 0.1 + 0.2 !== 0.3.
 */

export type Paise = number;

export const isPaise = (v: unknown): v is Paise =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Throws unless `v` is a non-negative whole number of paise. */
export const assertPaise = (v: unknown, label = "amount"): Paise => {
    if (!isPaise(v))
        throw new Error(
            `${label} must be a non-negative integer number of paise, got ${String(v)}`,
        );
    return v;
};

/**
 * "500" | "500.5" | 500.25 → 50000 | 50050 | 50025.
 * Rejects more than 2 decimals, negatives and non-numbers instead of silently rounding.
 */
export const rupeesToPaise = (rupees: number | string): Paise => {
    const s = typeof rupees === "number" ? String(rupees) : rupees.trim();
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) throw new Error(`Invalid rupee amount "${rupees}" (max 2 decimals, no negatives)`);
    if (m[1].length > 13) throw new Error(`Rupee amount too large: ${rupees}`); // parse would lose digits
    const paise = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
    if (!Number.isSafeInteger(paise)) throw new Error(`Rupee amount too large: ${rupees}`);
    return paise;
};

/** 50050 → 500.5 (for APIs that want rupees). */
export const paiseToRupees = (paise: Paise): number => assertPaise(paise) / 100;

const inrWhole = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
});
const inrPaise = new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
});

/** 106200 → "₹1,062"; 10650 → "₹106.50"; 10000000 → "₹1,00,000" (Indian digit grouping). */
export const formatINR = (paise: Paise): string => {
    assertPaise(paise);
    return paise % 100 === 0 ? inrWhole.format(paise / 100) : inrPaise.format(paise / 100);
};

/**
 * Percentage in basis points: 1800 bps = 18%. Rounds half up to whole paise.
 * The multiplication runs in BigInt, so amount × bps can never overflow, whatever the amount.
 */
export const applyBps = (amount: Paise, bps: number): Paise => {
    assertPaise(amount);
    if (!Number.isInteger(bps) || bps < 0) throw new Error(`Invalid basis points ${bps}`);
    const scaled = BigInt(amount) * BigInt(bps);
    return fromBigIntPaise((scaled + 5_000n) / 10_000n); // +half then floor = round half up
};

// ── Limits and totals ────────────────────────────────────────────────────────
// Single amounts live in INT columns (max 2,147,483,647 paise, about Rs 2.14 crore).
// Totals live in BIGINT columns and come back from Prisma as `bigint`.

/** Largest single payment / fee / price we accept: Rs 10 lakh. Anything above is a typo or abuse. */
export const MAX_SINGLE_AMOUNT_PAISE: Paise = 10_00_000_00;

/** For request validation: a single transaction amount, 0 … Rs 10 lakh. */
export const isSingleAmount = (v: unknown): v is Paise =>
    isPaise(v) && v <= MAX_SINGLE_AMOUNT_PAISE;

/**
 * Add up amounts exactly. Throws instead of returning a silently wrong total if the sum ever
 * passes JavaScript's exact-integer limit (about Rs 90 lakh crore).
 */
export const sumPaise = (amounts: Iterable<Paise | bigint>): Paise => {
    let total = 0n;
    for (const a of amounts) total += typeof a === "bigint" ? a : BigInt(assertPaise(a));
    return fromBigIntPaise(total);
};

/**
 * A BIGINT money value from the database (or a BigInt calculation) → a plain number for code and JSON.
 * JSON.stringify throws on bigint, so totals are converted here before they leave the API.
 */
export function fromBigIntPaise(value: bigint): Paise;
export function fromBigIntPaise(value: bigint | null): Paise | null;
export function fromBigIntPaise(value: bigint | null): Paise | null {
    if (value === null) return null;
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Money value ${value} is outside the exact range for paise`);
    }
    return Number(value);
}

// ── GST (for PlatformInvoice) ────────────────────────────────────────────────

export type GstBreakup = { cgst: Paise; sgst: Paise } | { igst: Paise };

export type GstResult = {
    subtotalPaise: Paise;
    gstRateBps: number;
    gstPaise: Paise;
    totalPaise: Paise;
    taxBreakup: GstBreakup;
};

/** Official GST state codes (first 2 digits of a GSTIN). */
const GST_STATE_CODES: Record<string, string> = {
    "jammu and kashmir": "01",
    "himachal pradesh": "02",
    punjab: "03",
    chandigarh: "04",
    uttarakhand: "05",
    haryana: "06",
    delhi: "07",
    rajasthan: "08",
    "uttar pradesh": "09",
    bihar: "10",
    sikkim: "11",
    "arunachal pradesh": "12",
    nagaland: "13",
    manipur: "14",
    mizoram: "15",
    tripura: "16",
    meghalaya: "17",
    assam: "18",
    "west bengal": "19",
    jharkhand: "20",
    odisha: "21",
    chhattisgarh: "22",
    "madhya pradesh": "23",
    gujarat: "24",
    "dadra and nagar haveli and daman and diu": "26",
    maharashtra: "27",
    karnataka: "29",
    goa: "30",
    lakshadweep: "31",
    kerala: "32",
    "tamil nadu": "33",
    puducherry: "34",
    "andaman and nicobar islands": "35",
    telangana: "36",
    "andhra pradesh": "37",
    ladakh: "38",
};
// Common short forms people type into address forms
const STATE_ALIASES: Record<string, string> = {
    jk: "01",
    hp: "02",
    pb: "03",
    ch: "04",
    uk: "05",
    hr: "06",
    dl: "07",
    "new delhi": "07",
    rj: "08",
    up: "09",
    br: "10",
    sk: "11",
    ar: "12",
    nl: "13",
    mn: "14",
    mz: "15",
    tr: "16",
    ml: "17",
    as: "18",
    wb: "19",
    jh: "20",
    od: "21",
    orissa: "21",
    cg: "22",
    mp: "23",
    gj: "24",
    mh: "27",
    ka: "29",
    ga: "30",
    kl: "32",
    tn: "33",
    py: "34",
    pondicherry: "34",
    ts: "36",
    tg: "36",
    ap: "37",
    la: "38",
};

/**
 * Turn a state name, short code ("MH"), GST code ("27") or full GSTIN ("27ABCDE1234F1Z5") into the
 * 2-digit GST state code. Returns null if unrecognised.
 */
export const gstStateCode = (value: string | null | undefined): string | null => {
    if (!value) return null;
    const v = value.trim().toLowerCase().replace(/\s+/g, " ").replace(/&/g, "and");
    if (/^\d{2}[a-z0-9]{13}$/.test(v)) return v.slice(0, 2); // GSTIN
    if (/^\d{2}$/.test(v)) return Object.values(GST_STATE_CODES).includes(v) ? v : null;
    return GST_STATE_CODES[v] ?? STATE_ALIASES[v] ?? null;
};

/**
 * Indian GST on a subtotal.
 * Same state as the supplier → CGST + SGST (half each); different state → IGST (full).
 * States are compared by GST state code, so "Maharashtra", "MH", "27" and a GSTIN starting with 27 all match.
 * Unknown buyer state → IGST (the safe default for inter-state supply).
 * The two halves always add up exactly to gstPaise (odd paise go to SGST).
 */
export const computeGst = (
    subtotalPaise: Paise,
    opts: { rateBps?: number; supplierState: string; buyerState?: string | null },
): GstResult => {
    const gstRateBps = opts.rateBps ?? 1800;
    const gstPaise = applyBps(subtotalPaise, gstRateBps);
    const supplierCode = gstStateCode(opts.supplierState);
    if (!supplierCode) throw new Error(`Unknown supplier state "${opts.supplierState}"`);
    const sameState = gstStateCode(opts.buyerState) === supplierCode;
    const cgst = Math.floor(gstPaise / 2);
    const taxBreakup: GstBreakup = sameState ? { cgst, sgst: gstPaise - cgst } : { igst: gstPaise };
    return {
        subtotalPaise,
        gstRateBps,
        gstPaise,
        totalPaise: subtotalPaise + gstPaise,
        taxBreakup,
    };
};

/** Monthly-equivalent of a price, for MRR: yearly prices count as 1/12 per month. */
export const monthlyEquivalent = (amountPaise: Paise, interval: "MONTHLY" | "YEARLY"): Paise =>
    interval === "YEARLY" ? Math.round(assertPaise(amountPaise) / 12) : assertPaise(amountPaise);
