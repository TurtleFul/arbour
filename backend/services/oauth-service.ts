import crypto from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index";
import {
    oauthAuthCode,
    oauthClient,
    oauthGrant,
    oauthToken,
    user as userTable,
} from "../db/schema";
import { Settings } from "../settings";
import { API_SCOPES, DEFAULT_ALLOWED_SCOPES, isValidScope } from "../../common/api-scopes";
import type { ApiMcpSettings, ApiScope, OAuthGrantSummary } from "../../common/api-scopes";

const AUTH_CODE_TTL_MS = 60 * 1000; // 60 seconds
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const LAST_USED_UPDATE_THROTTLE_MS = 60 * 1000;

export class OAuthError extends Error {
    public readonly errorCode: string;
    public readonly statusCode: number;

    constructor(errorCode: string, description: string, statusCode = 400) {
        super(description);
        this.name = "OAuthError";
        this.errorCode = errorCode;
        this.statusCode = statusCode;
    }
}

export interface VerifiedAccessToken {
    grantId: number;
    clientId: string;
    clientName: string;
    userId: number;
    scopes: ApiScope[];
}

export function sha256Hex(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
}

export function generateOpaqueToken(prefix = ""): string {
    const raw = crypto.randomBytes(32).toString("base64url");
    return prefix ? `${prefix}_${raw}` : raw;
}

export function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
    if (!codeVerifier || !expectedChallenge) {
        return false;
    }
    // RFC 7636: verifier length 43..128 chars
    if (codeVerifier.length < 43 || codeVerifier.length > 128) {
        return false;
    }
    const computed = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const a = Buffer.from(computed);
    const b = Buffer.from(expectedChallenge);
    if (a.length !== b.length) {
        return false;
    }
    return crypto.timingSafeEqual(a, b);
}

export function isValidRedirectUri(uri: string): boolean {
    if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048) {
        return false;
    }
    if (uri.includes("*") || uri.includes("#")) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(uri);
    } catch {
        return false;
    }
    if (parsed.protocol === "https:") {
        return Boolean(parsed.hostname);
    }
    if (parsed.protocol === "http:") {
        const host = parsed.hostname.toLowerCase();
        return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    }
    return false;
}

export async function getApiMcpSettings(): Promise<ApiMcpSettings> {
    const raw = await Settings.getSettings("api");
    const enabled = raw.apiMcpEnabled === true;
    const externalUrl =
        typeof raw.apiExternalUrl === "string" ? raw.apiExternalUrl.trim().replace(/\/+$/, "") : "";
    let allowedScopes: ApiScope[] = DEFAULT_ALLOWED_SCOPES;
    if (Array.isArray(raw.apiAllowedScopes)) {
        allowedScopes = raw.apiAllowedScopes.filter(
            (s: unknown): s is ApiScope => typeof s === "string" && isValidScope(s),
        );
    }
    return {
        apiMcpEnabled: enabled,
        apiExternalUrl: externalUrl,
        apiAllowedScopes: allowedScopes,
    };
}

export async function setApiMcpSettings(partial: Partial<ApiMcpSettings>): Promise<ApiMcpSettings> {
    const current = await getApiMcpSettings();
    const next: ApiMcpSettings = {
        apiMcpEnabled:
            typeof partial.apiMcpEnabled === "boolean"
                ? partial.apiMcpEnabled
                : current.apiMcpEnabled,
        apiExternalUrl:
            typeof partial.apiExternalUrl === "string"
                ? partial.apiExternalUrl.trim().replace(/\/+$/, "")
                : current.apiExternalUrl,
        apiAllowedScopes: Array.isArray(partial.apiAllowedScopes)
            ? Array.from(
                  new Set(
                      partial.apiAllowedScopes.filter(
                          (s): s is ApiScope => typeof s === "string" && isValidScope(s),
                      ),
                  ),
              )
            : current.apiAllowedScopes,
    };

    if (next.apiExternalUrl !== "") {
        let parsed: URL;
        try {
            parsed = new URL(next.apiExternalUrl);
        } catch {
            throw new Error("External Base URL must be a valid http:// or https:// URL");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new Error("External Base URL must use http:// or https://");
        }
    }

    await Settings.setSettings("api", {
        apiMcpEnabled: next.apiMcpEnabled,
        apiExternalUrl: next.apiExternalUrl,
        apiAllowedScopes: next.apiAllowedScopes,
    });

    return next;
}

export function intersectAllowedScopes(
    requested: ApiScope[],
    allowedCeiling: ApiScope[],
): ApiScope[] {
    const allowedSet = new Set(allowedCeiling);
    return Array.from(new Set(requested.filter((s) => allowedSet.has(s))));
}

export function registerClient(input: { clientName?: string; redirectUris: string[] }) {
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
        throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array");
    }
    if (input.redirectUris.length > 10) {
        throw new OAuthError("invalid_redirect_uri", "Too many redirect_uris (max 10)");
    }
    for (const uri of input.redirectUris) {
        if (!isValidRedirectUri(uri)) {
            throw new OAuthError(
                "invalid_redirect_uri",
                `Invalid redirect_uri '${uri}'. Must be https:// or http://localhost (no wildcards or fragments).`,
            );
        }
    }

    const clientName =
        typeof input.clientName === "string" && input.clientName.trim()
            ? input.clientName.trim().slice(0, 120)
            : "MCP Client";

    const clientId = generateOpaqueToken("arbour_cli");
    const createdAt = Date.now();

    getDb()
        .insert(oauthClient)
        .values({
            clientId,
            clientName,
            redirectUris: JSON.stringify(input.redirectUris),
            isDynamic: true,
            createdAt,
        })
        .run();

    return {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: input.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        client_id_issued_at: Math.floor(createdAt / 1000),
    };
}

export function getClientById(
    clientId: string,
): { clientId: string; clientName: string; redirectUris: string[] } | null {
    const row = getDb().select().from(oauthClient).where(eq(oauthClient.clientId, clientId)).get();
    if (!row) {
        return null;
    }
    let redirectUris: string[];
    try {
        redirectUris = JSON.parse(row.redirectUris);
    } catch {
        redirectUris = [];
    }
    return {
        clientId: row.clientId,
        clientName: row.clientName,
        redirectUris,
    };
}

export async function createAuthorizationCode(params: {
    clientId: string;
    userId: number;
    redirectUri: string;
    approvedScopes: ApiScope[];
    codeChallenge: string;
}): Promise<{ code: string; grantedScopes: ApiScope[] }> {
    const client = getClientById(params.clientId);
    if (!client) {
        throw new OAuthError("invalid_client", "Unknown client_id");
    }
    if (!client.redirectUris.includes(params.redirectUri)) {
        throw new OAuthError(
            "invalid_redirect_uri",
            "redirect_uri is not registered for this client",
        );
    }
    if (!params.codeChallenge || params.codeChallenge.length < 32) {
        throw new OAuthError("invalid_request", "Valid PKCE code_challenge (S256) is required");
    }

    const settings = await getApiMcpSettings();
    const grantedScopes = intersectAllowedScopes(params.approvedScopes, settings.apiAllowedScopes);
    if (grantedScopes.length === 0) {
        throw new OAuthError("invalid_scope", "At least one allowed scope must be approved");
    }

    const code = generateOpaqueToken("arbour_code");
    const codeHash = sha256Hex(code);

    getDb()
        .insert(oauthAuthCode)
        .values({
            codeHash,
            clientId: params.clientId,
            userId: params.userId,
            redirectUri: params.redirectUri,
            scopes: JSON.stringify(grantedScopes),
            codeChallenge: params.codeChallenge,
            expiresAt: Date.now() + AUTH_CODE_TTL_MS,
            usedAt: null,
        })
        .run();

    return { code, grantedScopes };
}

export async function exchangeAuthorizationCode(params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
}) {
    const db = getDb();
    const codeHash = sha256Hex(params.code);
    const now = Date.now();

    const row = db.select().from(oauthAuthCode).where(eq(oauthAuthCode.codeHash, codeHash)).get();

    if (!row) {
        throw new OAuthError("invalid_grant", "Invalid authorization code");
    }
    if (row.usedAt !== null) {
        throw new OAuthError("invalid_grant", "Authorization code has already been used");
    }
    if (row.expiresAt < now) {
        throw new OAuthError("invalid_grant", "Authorization code has expired");
    }
    if (row.clientId !== params.clientId || row.redirectUri !== params.redirectUri) {
        throw new OAuthError("invalid_grant", "client_id or redirect_uri mismatch");
    }
    if (!verifyPkceS256(params.codeVerifier, row.codeChallenge)) {
        throw new OAuthError("invalid_grant", "PKCE code_verifier verification failed");
    }

    const settings = await getApiMcpSettings();
    const rawScopes: ApiScope[] = JSON.parse(row.scopes);
    const effectiveScopes = intersectAllowedScopes(rawScopes, settings.apiAllowedScopes);
    if (effectiveScopes.length === 0) {
        throw new OAuthError(
            "invalid_scope",
            "Granted scopes are no longer permitted by server settings",
        );
    }

    const accessToken = generateOpaqueToken("arbour_at");
    const refreshToken = generateOpaqueToken("arbour_rt");
    const familyId = crypto.randomUUID();

    db.transaction((tx) => {
        // Atomically mark auth code as used
        const updated = tx
            .update(oauthAuthCode)
            .set({ usedAt: now })
            .where(and(eq(oauthAuthCode.codeHash, codeHash), isNull(oauthAuthCode.usedAt)))
            .returning({ codeHash: oauthAuthCode.codeHash })
            .all();

        if (updated.length === 0) {
            throw new OAuthError("invalid_grant", "Authorization code has already been used");
        }

        const grant = tx
            .insert(oauthGrant)
            .values({
                clientId: row.clientId,
                userId: row.userId,
                scopes: JSON.stringify(effectiveScopes),
                createdAt: now,
                lastUsedAt: now,
                revokedAt: null,
            })
            .returning()
            .get();

        tx.insert(oauthToken)
            .values([
                {
                    tokenHash: sha256Hex(accessToken),
                    grantId: grant.id,
                    tokenType: "access",
                    scopes: JSON.stringify(effectiveScopes),
                    familyId,
                    expiresAt: now + ACCESS_TOKEN_TTL_MS,
                    revokedAt: null,
                },
                {
                    tokenHash: sha256Hex(refreshToken),
                    grantId: grant.id,
                    tokenType: "refresh",
                    scopes: JSON.stringify(effectiveScopes),
                    familyId,
                    expiresAt: now + REFRESH_TOKEN_TTL_MS,
                    revokedAt: null,
                },
            ])
            .run();
    });

    return {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: effectiveScopes.join(" "),
    };
}

export async function refreshAccessToken(params: { refreshToken: string; clientId?: string }) {
    const db = getDb();
    const tokenHash = sha256Hex(params.refreshToken);
    const now = Date.now();

    const row = db.select().from(oauthToken).where(eq(oauthToken.tokenHash, tokenHash)).get();

    if (!row || row.tokenType !== "refresh") {
        throw new OAuthError("invalid_grant", "Invalid refresh token");
    }

    const grant = db.select().from(oauthGrant).where(eq(oauthGrant.id, row.grantId)).get();

    if (!grant) {
        throw new OAuthError("invalid_grant", "Grant not found");
    }

    if (params.clientId && grant.clientId !== params.clientId) {
        throw new OAuthError("invalid_grant", "client_id mismatch");
    }

    // Replay detection: if a previously rotated/revoked refresh token is reused, revoke the whole family & grant
    if (row.revokedAt !== null) {
        db.transaction((tx) => {
            tx.update(oauthToken)
                .set({ revokedAt: now })
                .where(eq(oauthToken.familyId, row.familyId))
                .run();
            tx.update(oauthGrant).set({ revokedAt: now }).where(eq(oauthGrant.id, grant.id)).run();
        });
        throw new OAuthError("invalid_grant", "Refresh token reuse detected; grant revoked");
    }

    if (grant.revokedAt !== null) {
        throw new OAuthError("invalid_grant", "Grant has been revoked");
    }
    if (row.expiresAt < now) {
        throw new OAuthError("invalid_grant", "Refresh token has expired");
    }

    const owner = db
        .select({ active: userTable.active })
        .from(userTable)
        .where(eq(userTable.id, grant.userId))
        .get();
    if (!owner || !owner.active) {
        throw new OAuthError("invalid_grant", "User account is inactive");
    }

    const settings = await getApiMcpSettings();
    const rawScopes: ApiScope[] = JSON.parse(row.scopes);
    const effectiveScopes = intersectAllowedScopes(rawScopes, settings.apiAllowedScopes);
    if (effectiveScopes.length === 0) {
        throw new OAuthError(
            "invalid_scope",
            "Granted scopes are no longer permitted by server settings",
        );
    }

    const newAccessToken = generateOpaqueToken("arbour_at");
    const newRefreshToken = generateOpaqueToken("arbour_rt");

    let rotated = false;
    db.transaction((tx) => {
        // Atomically rotate old refresh token — if another concurrent request already
        // rotated it while we awaited settings, treat it as token reuse and revoke the family.
        const updated = tx
            .update(oauthToken)
            .set({ revokedAt: now })
            .where(and(eq(oauthToken.tokenHash, tokenHash), isNull(oauthToken.revokedAt)))
            .returning({ tokenHash: oauthToken.tokenHash })
            .all();

        if (updated.length === 0) {
            tx.update(oauthToken)
                .set({ revokedAt: now })
                .where(eq(oauthToken.familyId, row.familyId))
                .run();
            tx.update(oauthGrant).set({ revokedAt: now }).where(eq(oauthGrant.id, grant.id)).run();
            return;
        }

        rotated = true;

        tx.update(oauthGrant).set({ lastUsedAt: now }).where(eq(oauthGrant.id, grant.id)).run();

        tx.insert(oauthToken)
            .values([
                {
                    tokenHash: sha256Hex(newAccessToken),
                    grantId: grant.id,
                    tokenType: "access",
                    scopes: JSON.stringify(effectiveScopes),
                    familyId: row.familyId,
                    expiresAt: now + ACCESS_TOKEN_TTL_MS,
                    revokedAt: null,
                },
                {
                    tokenHash: sha256Hex(newRefreshToken),
                    grantId: grant.id,
                    tokenType: "refresh",
                    scopes: JSON.stringify(effectiveScopes),
                    familyId: row.familyId,
                    expiresAt: now + REFRESH_TOKEN_TTL_MS,
                    revokedAt: null,
                },
            ])
            .run();
    });

    if (!rotated) {
        throw new OAuthError("invalid_grant", "Refresh token reuse detected; grant revoked");
    }

    return {
        access_token: newAccessToken,
        token_type: "Bearer",
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: newRefreshToken,
        scope: effectiveScopes.join(" "),
    };
}

export async function verifyAccessToken(rawToken: string): Promise<VerifiedAccessToken | null> {
    if (!rawToken) {
        return null;
    }
    const db = getDb();
    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();

    const row = db
        .select({
            tokenType: oauthToken.tokenType,
            tokenScopes: oauthToken.scopes,
            expiresAt: oauthToken.expiresAt,
            tokenRevokedAt: oauthToken.revokedAt,
            grantId: oauthGrant.id,
            clientId: oauthGrant.clientId,
            userId: oauthGrant.userId,
            grantRevokedAt: oauthGrant.revokedAt,
            lastUsedAt: oauthGrant.lastUsedAt,
            clientName: oauthClient.clientName,
            userActive: userTable.active,
        })
        .from(oauthToken)
        .innerJoin(oauthGrant, eq(oauthToken.grantId, oauthGrant.id))
        .innerJoin(oauthClient, eq(oauthGrant.clientId, oauthClient.clientId))
        .innerJoin(userTable, eq(oauthGrant.userId, userTable.id))
        .where(eq(oauthToken.tokenHash, tokenHash))
        .get();

    if (!row || !row.userActive) {
        return null;
    }
    if (row.tokenType !== "access" || row.tokenRevokedAt !== null || row.grantRevokedAt !== null) {
        return null;
    }
    if (row.expiresAt < now) {
        return null;
    }

    const settings = await getApiMcpSettings();
    const rawScopes: ApiScope[] = JSON.parse(row.tokenScopes);
    const effectiveScopes = intersectAllowedScopes(rawScopes, settings.apiAllowedScopes);

    // Throttled update of lastUsedAt
    if (!row.lastUsedAt || now - row.lastUsedAt > LAST_USED_UPDATE_THROTTLE_MS) {
        db.update(oauthGrant).set({ lastUsedAt: now }).where(eq(oauthGrant.id, row.grantId)).run();
    }

    return {
        grantId: row.grantId,
        clientId: row.clientId,
        clientName: row.clientName,
        userId: row.userId,
        scopes: effectiveScopes,
    };
}

export function revokeToken(rawToken: string): void {
    const db = getDb();
    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();

    const row = db.select().from(oauthToken).where(eq(oauthToken.tokenHash, tokenHash)).get();

    if (!row) {
        return; // RFC 7009: revoking an unknown token is a no-op success
    }

    if (row.tokenType === "refresh") {
        // Revoking a refresh token revokes the grant and all its tokens
        revokeGrant(row.grantId);
    } else {
        db.update(oauthToken)
            .set({ revokedAt: now })
            .where(eq(oauthToken.tokenHash, tokenHash))
            .run();
    }
}

export function revokeGrant(grantId: number): void {
    const db = getDb();
    const now = Date.now();
    db.transaction((tx) => {
        tx.update(oauthGrant).set({ revokedAt: now }).where(eq(oauthGrant.id, grantId)).run();
        tx.update(oauthToken).set({ revokedAt: now }).where(eq(oauthToken.grantId, grantId)).run();
    });
}

export function listActiveGrants(): OAuthGrantSummary[] {
    const db = getDb();
    const rows = db
        .select({
            id: oauthGrant.id,
            clientId: oauthGrant.clientId,
            clientName: oauthClient.clientName,
            scopes: oauthGrant.scopes,
            createdAt: oauthGrant.createdAt,
            lastUsedAt: oauthGrant.lastUsedAt,
            revokedAt: oauthGrant.revokedAt,
        })
        .from(oauthGrant)
        .innerJoin(oauthClient, eq(oauthGrant.clientId, oauthClient.clientId))
        .where(isNull(oauthGrant.revokedAt))
        .orderBy(desc(oauthGrant.createdAt))
        .all();

    return rows.map((r) => ({
        id: r.id,
        clientId: r.clientId,
        clientName: r.clientName,
        scopes: JSON.parse(r.scopes) as ApiScope[],
        createdAt: r.createdAt,
        lastUsedAt: r.lastUsedAt,
        revokedAt: r.revokedAt,
    }));
}

export function getAllSupportedScopes(): ApiScope[] {
    return [...API_SCOPES];
}
