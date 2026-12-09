import bcrypt from "bcryptjs";
import crypto from "crypto";
const saltRounds = 10;

/**
 * Hash a password asynchronously using Bun's native bcrypt implementation
 * (avoids blocking the event loop while remaining compatible with existing $2a$/$2b$ hashes).
 */
export async function generatePasswordHash(password : string): Promise<string> {
    if (password.length === 0) {
        return await bcrypt.hash(password, saltRounds);
    }
    return await Bun.password.hash(password, {
        algorithm: "bcrypt",
        cost: saltRounds,
    });
}

/**
 * Verify a password against a bcrypt hash asynchronously.
 */
export async function verifyPassword(password : string, hash : string): Promise<boolean> {
    if (!hash) {
        return false;
    }
    if (password.length === 0) {
        try {
            return await bcrypt.compare(password, hash);
        } catch {
            return false;
        }
    }
    try {
        return await Bun.password.verify(password, hash);
    } catch {
        return false;
    }
}

/**
 * Does the hash need to be rehashed?
 */
export function needRehashPassword(_hash : string) : boolean {
    return false;
}

export const SHAKE256_LENGTH = 16;

/**
 * @param {string} data The data to be hashed
 * @param {number} len Output length of the hash
 * @returns {string} The hashed data in hex format
 */
export function shake256(data : string, len : number) {
    if (!data) {
        return "";
    }
    return crypto.createHash("shake256", { outputLength: len })
        .update(data)
        .digest("hex");
}
