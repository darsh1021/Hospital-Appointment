/**
 * Phone numbers are stored in E.164: "+919876543210".
 * Patients type them every possible way ("98765 43210", "09876543210", "+91-98765-43210"),
 * so everything goes through normalizeIndianMobile() before it touches the database.
 */

/** Indian mobile numbers are 10 digits starting with 6, 7, 8 or 9. */
const IN_MOBILE = /^[6-9]\d{9}$/;

/**
 * Normalise an Indian mobile number to E.164, or return null if it isn't one.
 *   "98765 43210" | "09876543210" | "919876543210" | "+91 98765-43210" → "+919876543210"
 */
export const normalizeIndianMobile = (input: string | null | undefined): string | null => {
    if (!input) return null;
    const trimmed = input.trim();
    if (trimmed.length > 25) return null;
    let digits = trimmed.replace(/[\s\-().]/g, "");
    // "00" is the international dialling prefix: "0091 98765 43210" = "+91 98765 43210"
    if (digits.startsWith("00")) digits = `+${digits.slice(2)}`;
    const international = digits.startsWith("+");
    digits = digits.replace(/^\+/, "");
    if (!/^\d+$/.test(digits)) return null;

    if (international) {
        if (!digits.startsWith("91")) return null; // a non-Indian international number
        digits = digits.slice(2);
    } else if (digits.length === 12 && digits.startsWith("91")) {
        digits = digits.slice(2);
    }
    // A trunk "0" before the 10 digits: "09876543210", "+91 098765 43210"
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    return IN_MOBILE.test(digits) ? `+91${digits}` : null;
};

export const isIndianMobile = (input: string | null | undefined): boolean =>
    normalizeIndianMobile(input) !== null;

/**
 * For logs and staff screens that shouldn't show the full number: "+919876543210" → "+91 98XXXXX210".
 * Never log full phone numbers (personal data).
 */
export const maskPhone = (e164: string | null | undefined): string => {
    if (!e164) return "";
    const m = /^\+91(\d{2})\d{5}(\d{3})$/.exec(e164);
    return m ? `+91 ${m[1]}XXXXX${m[2]}` : e164.replace(/\d(?=\d{3})/g, "X");
};

/** "+919876543210" → "+91 98765 43210" for display. */
export const formatIndianMobile = (e164: string): string => {
    const m = /^\+91(\d{5})(\d{5})$/.exec(e164);
    return m ? `+91 ${m[1]} ${m[2]}` : e164;
};
