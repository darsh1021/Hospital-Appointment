/**
 * Pure rules for a clinic owner's payout details (no database).
 *
 *   UPI ID (VPA)   name@bank-handle         "drmehta@okicici", "9876543210@ybl"
 *   IFSC           4 letters, 0, 6 chars    "HDFC0001234" (5th character is always zero)
 *   Account no.    9–18 digits (Indian banks)
 */

export const isValidUpiId = (v: string) =>
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,255}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/.test(v);

export const isValidIfsc = (v: string) => /^[A-Z]{4}0[A-Z0-9]{6}$/.test(v);

export const isValidAccountNumber = (v: string) => /^\d{9,18}$/.test(v);

/** Spaces / dashes people type when copying from a passbook: "1234 5678-9012" → "123456789012". */
export const cleanAccountNumber = (v: string) => v.replace(/[\s-]/g, "");

/** "123456789012" → "••••9012" (the only form the API ever returns). */
export const maskAccountNumber = (last4: string | null) => (last4 ? `••••${last4}` : null);

/** First 4 letters of the IFSC are the bank: shown as a hint until the bank name is filled in. */
export const bankCodeFromIfsc = (ifsc: string) => ifsc.slice(0, 4);
