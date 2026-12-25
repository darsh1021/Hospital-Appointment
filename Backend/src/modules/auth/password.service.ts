import { hashPassword, needsRehash, passwordProblems, verifyPassword } from "../../utils/crypto.js";
import { errors } from "../../utils/errors.js";

/**
 * Password checks shared by staff and platform login.
 *
 * Checking a password costs ~60 ms. When the account doesn't exist we still check against a
 * dummy hash, so the response time doesn't reveal which emails are registered.
 */
let dummyHash: Promise<string> | null = null;

/**
 * True only if the account exists, is active and the password matches. A wrong password and a
 * deactivated account look the same to the caller (never confirm that a password was right).
 */
export const checkLoginPassword = async (
    password: string,
    account: { passwordHash: string; isActive: boolean } | null,
): Promise<boolean> => {
    if (!account) {
        dummyHash ??= hashPassword("not-a-real-password-placeholder");
        await verifyPassword(password, await dummyHash);
        return false;
    }
    return (await verifyPassword(password, account.passwordHash)) && account.isActive;
};

/** After a successful login: a new hash if the stored one is outdated (e.g. bcrypt → argon2id). */
export const upgradedHash = async (password: string, storedHash: string) =>
    needsRehash(storedHash) ? hashPassword(password) : undefined;

/** Throws 422 with a readable message when a new password breaks the rules. */
export const assertStrongPassword = (password: string, field = "password") => {
    const problems = passwordProblems(password);
    if (problems.length) throw errors.validation({ [field]: `Needs ${problems.join(", ")}.` });
};
