import { describe, expect, test } from "bun:test";
import { generateTotp, verifyTotp } from "../utils/totp";

describe("TOTP (RFC 6238)", () => {
    // Standard RFC 6238 / RFC 4226 test secret ("12345678901234567890" in Base32)
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    test("generates and verifies a valid 6-digit code at the same timestamp", () => {
        const now = 1_700_000_000_000;
        const code = generateTotp(secret, now);
        expect(code).toMatch(/^\d{6}$/);
        expect(verifyTotp(code, secret, now)).toBe(true);
    });

    test("accepts codes within ±1 time step window", () => {
        const now = 1_700_000_000_000;
        const prevCode = generateTotp(secret, now - 30_000);
        const nextCode = generateTotp(secret, now + 30_000);
        expect(verifyTotp(prevCode, secret, now, 1)).toBe(true);
        expect(verifyTotp(nextCode, secret, now, 1)).toBe(true);
    });

    test("rejects codes outside the time window and invalid inputs", () => {
        const now = 1_700_000_000_000;
        const staleCode = generateTotp(secret, now - 120_000);
        expect(verifyTotp(staleCode, secret, now, 1)).toBe(false);
        expect(verifyTotp("abcdef", secret, now)).toBe(false);
        expect(verifyTotp("12345", secret, now)).toBe(false);
        expect(verifyTotp("123456", null, now)).toBe(false);
        expect(verifyTotp("", secret, now)).toBe(false);
    });
});
