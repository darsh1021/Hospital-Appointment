import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import argon2 from "argon2";
import bcrypt from "bcryptjs";

/**
 * Randomness and hashing. Everything here uses node:crypto (CSPRNG), never Math.random.
 */

/** Uppercase letters + digits without look-alikes (no 0/O, 1/I/L): safe to read aloud or type from a slip. */
export const READABLE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Random string of `length` chars from `alphabet`, uniformly distributed. */
export const randomString = (length: number, alphabet = READABLE_ALPHABET): string => {
    let out = "";
    for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
    return out;
};

/** Public tracking code printed on the token slip: /track/K7P2QX. 31^6 ≈ 887M combinations. */
export const generatePublicCode = (length = 6): string => randomString(length);

/** Opaque refresh token for the client (256 bits). Only its sha256 is stored (AuthSession.refreshTokenHash). */
export const generateRefreshToken = (): string => randomBytes(32).toString("base64url");

export const sha256Hex = (value: string): string =>
    createHash("sha256").update(value).digest("hex");

export const hmacSha256Hex = (secret: string, value: string): string =>
    createHmac("sha256", secret).update(value).digest("hex");

/** Constant-time string comparison (avoids timing attacks on codes and hashes). */
export const safeEqual = (a: string, b: string): boolean => {
    const ba = Buffer.from(a),
        bb = Buffer.from(b);
    return ba.length === bb.length && timingSafeEqual(ba, bb);
};

// ── Passwords (staff + platform users) ───────────────────────────────────────
// Argon2id with OWASP's recommended settings (19 MiB, 2 passes). It runs in libuv's thread pool,
// so logins don't freeze the event loop. (bcryptjs is pure JS: a cost-12 hash blocked the loop ~100 ms,
// which would stutter every live queue update during staff logins.)
// Older bcrypt hashes ($2a$/$2b$, e.g. the dev seed) still verify; needsRehash() tells the login
// flow to upgrade them transparently.

const ARGON2_OPTIONS = {
    type: argon2.argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
} as const;

/** Upper bound so a 1 MB "password" can't be used to burn CPU. */
export const MAX_PASSWORD_LENGTH = 128;

export const hashPassword = (plain: string): Promise<string> => argon2.hash(plain, ARGON2_OPTIONS);

const isBcryptHash = (hash: string) => /^\$2[aby]\$\d{2}\$/.test(hash);

/** Verify against an argon2id or legacy bcrypt hash. Never throws on a malformed hash: returns false. */
export const verifyPassword = async (plain: string, hash: string): Promise<boolean> => {
    if (plain.length > MAX_PASSWORD_LENGTH) return false;
    try {
        return isBcryptHash(hash)
            ? await bcrypt.compare(plain, hash)
            : await argon2.verify(hash, plain);
    } catch {
        return false;
    }
};

/** True when a stored hash uses an old algorithm or weaker settings: re-hash it after a successful login. */
export const needsRehash = (hash: string): boolean =>
    isBcryptHash(hash) || argon2.needsRehash(hash, ARGON2_OPTIONS);

/**
 * Minimum password rule: 8+ chars with a lowercase, an uppercase, a digit and a symbol.
 * Returns the problems (empty = OK) so the UI can show all of them at once.
 */
export const passwordProblems = (pw: string): string[] => {
    const problems: string[] = [];
    if (pw.length < 8) problems.push("at least 8 characters");
    if (pw.length > MAX_PASSWORD_LENGTH) problems.push(`at most ${MAX_PASSWORD_LENGTH} characters`);
    if (!/[a-z]/.test(pw)) problems.push("a lowercase letter");
    if (!/[A-Z]/.test(pw)) problems.push("an uppercase letter");
    if (!/\d/.test(pw)) problems.push("a number");
    if (!/[^A-Za-z0-9]/.test(pw)) problems.push("a symbol");
    return problems;
};

/**
 * A temporary password the owner can read out or write down: "Temp-K7P2-QX94".
 * Readable characters only (no 0/O, 1/I), and it always satisfies passwordProblems()
 * (upper, lower, digit, symbol). The person must replace it at first login.
 */
export const generateTemporaryPassword = (): string =>
    `Temp-${randomString(4)}-${randomString(4, "23456789")}${randomString(2)}`;
