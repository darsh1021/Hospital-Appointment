import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Encrypt small secrets before they go into the database (bank account numbers today).
 * A database dump or backup alone then doesn't expose them: the key lives only in the server's
 * environment. AES-256-GCM is authenticated: a tampered value fails to decrypt instead of
 * decrypting to garbage. Format: "v1.<iv>.<tag>.<ciphertext>", all base64url.
 */
const VERSION = "v1";

const keyFrom = (base64Key: string) => {
    const key = Buffer.from(base64Key, "base64");
    if (key.length !== 32) throw new Error("Encryption key must be 32 bytes");
    return key;
};

export const encryptSecret = (plain: string, base64Key: string): string => {
    const iv = randomBytes(12); // fresh per value: the same number encrypts differently each time
    const cipher = createCipheriv("aes-256-gcm", keyFrom(base64Key), iv);
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [
        VERSION,
        iv.toString("base64url"),
        tag.toString("base64url"),
        data.toString("base64url"),
    ].join(".");
};

/** Throws if the value was tampered with or encrypted with a different key. */
export const decryptSecret = (box: string, base64Key: string): string => {
    const [version, iv, tag, data] = box.split(".");
    if (version !== VERSION || !iv || !tag || data === undefined) {
        throw new Error("Unrecognised secret format");
    }
    const decipher = createDecipheriv(
        "aes-256-gcm",
        keyFrom(base64Key),
        Buffer.from(iv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
        decipher.update(Buffer.from(data, "base64url")),
        decipher.final(),
    ]).toString("utf8");
};
