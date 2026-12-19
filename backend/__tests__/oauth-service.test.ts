import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import { initDb, getDb, closeDb } from "../db/index";
import { runMigrations } from "./helpers";
import { Settings } from "../settings";
import {
    createAuthorizationCode,
    exchangeAuthorizationCode,
    getApiMcpSettings,
    isValidRedirectUri,
    listActiveGrants,
    OAuthError,
    refreshAccessToken,
    registerClient,
    revokeGrant,
    setApiMcpSettings,
    verifyAccessToken,
    verifyPkceS256,
} from "../services/oauth-service";

function makePkce() {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    return { verifier, challenge };
}

beforeEach(() => {
    const db = initDb(":memory:");
    runMigrations(db.$client);
    db.$client.run(
        "INSERT INTO user (id, username, password, active) VALUES (1, 'admin', 'hash', 1)",
    );
    Settings.cacheList = {};
});

afterEach(() => {
    Settings.stopCacheCleaner();
    Settings.cacheList = {};
    closeDb();
});

describe("OAuth redirect URI & PKCE validation", () => {
    test("accepts valid https and localhost redirect URIs", () => {
        expect(isValidRedirectUri("https://client.example.com/callback")).toBe(true);
        expect(isValidRedirectUri("http://localhost:8080/callback")).toBe(true);
        expect(isValidRedirectUri("http://127.0.0.1:51234/cb")).toBe(true);
        expect(isValidRedirectUri("http://[::1]:3000/cb")).toBe(true);
    });

    test("rejects insecure, wildcard, and fragment redirect URIs", () => {
        expect(isValidRedirectUri("http://example.com/callback")).toBe(false);
        expect(isValidRedirectUri("https://example.com/cb#frag")).toBe(false);
        expect(isValidRedirectUri("https://*.example.com/cb")).toBe(false);
        expect(isValidRedirectUri("javascript:alert(1)")).toBe(false);
        expect(isValidRedirectUri("")).toBe(false);
    });

    test("verifies PKCE S256 verifier against challenge", () => {
        const { verifier, challenge } = makePkce();
        expect(verifyPkceS256(verifier, challenge)).toBe(true);
        expect(verifyPkceS256(verifier + "x", challenge)).toBe(false);
        expect(verifyPkceS256("too-short", challenge)).toBe(false);
    });
});

describe("API & MCP Settings", () => {
    test("is disabled by default with safe default scopes", async () => {
        const settings = await getApiMcpSettings();
        expect(settings.apiMcpEnabled).toBe(false);
        expect(settings.apiExternalUrl).toBe("");
        expect(settings.apiAllowedScopes).toContain("hosts:read");
        expect(settings.apiAllowedScopes).toContain("stacks:read");
        expect(settings.apiAllowedScopes).not.toContain("stacks:delete");
        expect(settings.apiAllowedScopes).not.toContain("stacks:env:read");
    });

    test("persists updated settings and validates external URL", async () => {
        const updated = await setApiMcpSettings({
            apiMcpEnabled: true,
            apiExternalUrl: "https://arbour.homelab.local/",
            apiAllowedScopes: ["hosts:read", "stacks:read", "stacks:operate"],
        });
        expect(updated.apiMcpEnabled).toBe(true);
        expect(updated.apiExternalUrl).toBe("https://arbour.homelab.local");
        expect(updated.apiAllowedScopes).toEqual(["hosts:read", "stacks:read", "stacks:operate"]);

        await expect(
            setApiMcpSettings({ apiExternalUrl: "ftp://invalid.local" }),
        ).rejects.toThrow();
    });
});

describe("OAuth 2.1 lifecycle", () => {
    test("registers client, exchanges auth code with PKCE, verifies token, and rotates refresh token", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read", "stacks:read", "stacks:operate"],
        });

        const client = registerClient({
            clientName: "Test MCP Agent",
            redirectUris: ["http://127.0.0.1:9999/callback"],
        });
        expect(client.client_id).toStartWith("arbour_cli_");

        const { verifier, challenge } = makePkce();

        // Request includes stacks:delete which is blocked by global ceiling
        const { code, grantedScopes } = await createAuthorizationCode({
            clientId: client.client_id,
            userId: 1,
            redirectUri: "http://127.0.0.1:9999/callback",
            approvedScopes: ["hosts:read", "stacks:read", "stacks:delete"],
            codeChallenge: challenge,
        });
        expect(grantedScopes).toEqual(["hosts:read", "stacks:read"]);

        // Wrong PKCE verifier fails
        await expect(
            exchangeAuthorizationCode({
                code,
                clientId: client.client_id,
                redirectUri: "http://127.0.0.1:9999/callback",
                codeVerifier: "a".repeat(48),
            }),
        ).rejects.toBeInstanceOf(OAuthError);

        // Correct PKCE verifier succeeds
        const tokens = await exchangeAuthorizationCode({
            code,
            clientId: client.client_id,
            redirectUri: "http://127.0.0.1:9999/callback",
            codeVerifier: verifier,
        });
        expect(tokens.token_type).toBe("Bearer");
        expect(tokens.scope).toBe("hosts:read stacks:read");

        // Reusing auth code fails
        await expect(
            exchangeAuthorizationCode({
                code,
                clientId: client.client_id,
                redirectUri: "http://127.0.0.1:9999/callback",
                codeVerifier: verifier,
            }),
        ).rejects.toBeInstanceOf(OAuthError);

        // Verify access token
        const verified = await verifyAccessToken(tokens.access_token);
        expect(verified).not.toBeNull();
        expect(verified?.clientName).toBe("Test MCP Agent");
        expect(verified?.scopes).toEqual(["hosts:read", "stacks:read"]);

        // Narrowing global ceiling takes effect immediately on existing access token
        await setApiMcpSettings({ apiAllowedScopes: ["hosts:read"] });
        const narrowed = await verifyAccessToken(tokens.access_token);
        expect(narrowed?.scopes).toEqual(["hosts:read"]);

        // Refresh token rotation
        const rotated = await refreshAccessToken({
            refreshToken: tokens.refresh_token,
            clientId: client.client_id,
        });
        expect(rotated.access_token).not.toBe(tokens.access_token);
        expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

        // Replaying old refresh token triggers reuse detection and revokes grant
        await expect(
            refreshAccessToken({
                refreshToken: tokens.refresh_token,
                clientId: client.client_id,
            }),
        ).rejects.toBeInstanceOf(OAuthError);

        // Even the newly rotated access token is now revoked
        expect(await verifyAccessToken(rotated.access_token)).toBeNull();
        expect(listActiveGrants()).toHaveLength(0);
    });

    test("revoking a grant invalidates its active tokens", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read", "stacks:read"],
        });
        const client = registerClient({
            clientName: "Revocable Client",
            redirectUris: ["http://localhost:8765/cb"],
        });
        const { verifier, challenge } = makePkce();
        const { code } = await createAuthorizationCode({
            clientId: client.client_id,
            userId: 1,
            redirectUri: "http://localhost:8765/cb",
            approvedScopes: ["hosts:read"],
            codeChallenge: challenge,
        });
        const tokens = await exchangeAuthorizationCode({
            code,
            clientId: client.client_id,
            redirectUri: "http://localhost:8765/cb",
            codeVerifier: verifier,
        });

        const grants = listActiveGrants();
        expect(grants).toHaveLength(1);
        revokeGrant(grants[0].id);

        expect(await verifyAccessToken(tokens.access_token)).toBeNull();
        expect(listActiveGrants()).toHaveLength(0);
    });

    test("deactivating the user invalidates access and refresh tokens", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read"],
        });
        const client = registerClient({
            clientName: "User Check Client",
            redirectUris: ["http://localhost:8765/cb"],
        });
        const { verifier, challenge } = makePkce();
        const { code } = await createAuthorizationCode({
            clientId: client.client_id,
            userId: 1,
            redirectUri: "http://localhost:8765/cb",
            approvedScopes: ["hosts:read"],
            codeChallenge: challenge,
        });
        const tokens = await exchangeAuthorizationCode({
            code,
            clientId: client.client_id,
            redirectUri: "http://localhost:8765/cb",
            codeVerifier: verifier,
        });

        expect(await verifyAccessToken(tokens.access_token)).not.toBeNull();

        // Deactivate user
        getDb().$client.run("UPDATE user SET active = 0 WHERE id = 1");

        expect(await verifyAccessToken(tokens.access_token)).toBeNull();
        await expect(
            refreshAccessToken({
                refreshToken: tokens.refresh_token,
                clientId: client.client_id,
            }),
        ).rejects.toThrow(OAuthError);
    });

    test("concurrent refreshAccessToken calls only allow one rotation and revoke the family on collision", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read"],
        });
        const client = registerClient({
            clientName: "Race Client",
            redirectUris: ["http://localhost:8765/cb"],
        });
        const { verifier, challenge } = makePkce();
        const { code } = await createAuthorizationCode({
            clientId: client.client_id,
            userId: 1,
            redirectUri: "http://localhost:8765/cb",
            approvedScopes: ["hosts:read"],
            codeChallenge: challenge,
        });
        const tokens = await exchangeAuthorizationCode({
            code,
            clientId: client.client_id,
            redirectUri: "http://localhost:8765/cb",
            codeVerifier: verifier,
        });

        const results = await Promise.allSettled([
            refreshAccessToken({ refreshToken: tokens.refresh_token, clientId: client.client_id }),
            refreshAccessToken({ refreshToken: tokens.refresh_token, clientId: client.client_id }),
        ]);

        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(listActiveGrants()).toHaveLength(0);
    });
});
