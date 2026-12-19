import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Decode a Base32-encoded secret (RFC 4648) into a Buffer.
 * Falls back to raw UTF-8 bytes if the secret is not valid Base32 (matching legacy `notp` behavior).
 */
function decodeSecret(secret: string): Buffer {
    const cleaned = secret.replace(/[\s=-]+/g, "").toUpperCase();
    if (!cleaned || /[^A-Z2-7]/.test(cleaned)) {
        return Buffer.from(secret, "utf8");
    }

    let bits = 0;
    let value = 0;
    const bytes: number[] = [];

    for (const ch of cleaned) {
        value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }

    return Buffer.from(bytes);
}

/**
 * Generate a 6-digit RFC 6238 TOTP code for a given secret and unix timestamp (ms).
 */
export function generateTotp(secret: string, nowMs = Date.now(), stepSeconds = 30): string {
    const counter = Math.floor(nowMs / 1000 / stepSeconds);
    const key = decodeSecret(secret);
    const counterBuf = Buffer.alloc(8);
    counterBuf.writeBigUInt64BE(BigInt(counter));

    const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
        ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);

    return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Verify a 6-digit TOTP token against a secret within ±window time steps (default ±1 = ±30s).
 */
export function verifyTotp(
    token: string,
    secret: string | null | undefined,
    nowMs = Date.now(),
    window = 1,
    stepSeconds = 30,
): boolean {
    if (!token || !secret || typeof token !== "string" || !/^\d{6}$/.test(token)) {
        return false;
    }

    const tokenBuf = Buffer.from(token, "utf8");
    for (let delta = -window; delta <= window; delta++) {
        const expected = generateTotp(secret, nowMs + delta * stepSeconds * 1000, stepSeconds);
        const expectedBuf = Buffer.from(expected, "utf8");
        if (crypto.timingSafeEqual(tokenBuf, expectedBuf)) {
            return true;
        }
    }

    return false;
}
