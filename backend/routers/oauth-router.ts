import express from "express";
import type { Express, NextFunction, Request, Response, Router as ExpressRouter } from "express";
import jwt from "jsonwebtoken";
import { and, eq } from "drizzle-orm";
import type { ArbourServer } from "../arbour-server";
import { Router } from "../router";
import { getDb } from "../db/index";
import { user as userTable } from "../db/schema";
import { User } from "../models/user";
import { Settings } from "../settings";
import { shake256, SHAKE256_LENGTH } from "../password-hash";
import type { JWTDecoded } from "../util-server";
import { KumaRateLimiter } from "../rate-limiter";
import { API_SCOPE_METADATA, parseScopeString } from "../../common/api-scopes";
import type { ApiMcpSettings, ApiScope } from "../../common/api-scopes";
import {
    createAuthorizationCode,
    exchangeAuthorizationCode,
    getApiMcpSettings,
    getClientById,
    intersectAllowedScopes,
    OAuthError,
    refreshAccessToken,
    registerClient,
    revokeToken,
    verifyAccessToken,
} from "../services/oauth-service";
import type { VerifiedAccessToken } from "../services/oauth-service";

export interface OAuthRequest extends Request {
    oauth?: VerifiedAccessToken;
}

const registerRateLimiter = new KumaRateLimiter({
    tokensPerInterval: 20,
    interval: "minute",
    fireImmediately: true,
    errorMessage: "Too many client registration requests, please try again later.",
});

const tokenRateLimiter = new KumaRateLimiter({
    tokensPerInterval: 60,
    interval: "minute",
    fireImmediately: true,
    errorMessage: "Too many token requests, please try again later.",
});

const SAFE_HOST_RE = /^(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

function sanitizeProto(raw: string | undefined, fallback: string): string {
    const candidate = raw?.split(",")[0]?.trim().toLowerCase();
    if (candidate === "http" || candidate === "https") {
        return candidate;
    }
    return fallback === "https" ? "https" : "http";
}

function sanitizeHost(raw: string | undefined, fallback: string): string {
    const candidate = raw?.split(",")[0]?.trim();
    if (candidate && SAFE_HOST_RE.test(candidate)) {
        return candidate;
    }
    return SAFE_HOST_RE.test(fallback) ? fallback : "localhost:5001";
}

export async function resolvePublicBaseUrl(
    req: Request,
    settings: ApiMcpSettings,
): Promise<string> {
    if (settings.apiExternalUrl) {
        return settings.apiExternalUrl;
    }
    const trustProxy = Boolean(await Settings.get("trustProxy"));
    const reqHost = typeof req.headers.host === "string" ? req.headers.host : "localhost:5001";
    const reqProto = req.protocol === "https" ? "https" : "http";

    const forwardedProto =
        trustProxy && typeof req.headers["x-forwarded-proto"] === "string"
            ? req.headers["x-forwarded-proto"]
            : undefined;
    const forwardedHost =
        trustProxy && typeof req.headers["x-forwarded-host"] === "string"
            ? req.headers["x-forwarded-host"]
            : undefined;

    const proto = sanitizeProto(forwardedProto, reqProto);
    const host = sanitizeHost(forwardedHost, reqHost);
    return `${proto}://${host}`;
}

export async function requireApiEnabled(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    const settings = await getApiMcpSettings();
    if (!settings.apiMcpEnabled) {
        res.status(404).json({
            ok: false,
            error: {
                code: "not_found",
                message: "API & MCP access is disabled in Arbour settings.",
            },
        });
        return;
    }
    next();
}

export function requireOAuthBearer(requiredScopes: ApiScope[] = []) {
    return async (req: OAuthRequest, res: Response, next: NextFunction): Promise<void> => {
        const settings = await getApiMcpSettings();
        if (!settings.apiMcpEnabled) {
            res.status(404).json({
                ok: false,
                error: {
                    code: "not_found",
                    message: "API & MCP access is disabled in Arbour settings.",
                },
            });
            return;
        }

        const baseUrl = await resolvePublicBaseUrl(req, settings);
        const metadataSuffix = req.path.startsWith("/mcp")
            ? "/mcp"
            : req.path.startsWith("/api/v1")
              ? "/api/v1"
              : "";
        const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource${metadataSuffix}`;
        const advertisedScopes =
            requiredScopes.length > 0
                ? requiredScopes.join(" ")
                : settings.apiAllowedScopes.join(" ");
        const scopePart = advertisedScopes ? `, scope="${advertisedScopes}"` : "";

        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            res.setHeader(
                "WWW-Authenticate",
                `Bearer resource_metadata="${resourceMetadataUrl}"${scopePart}`,
            );
            res.status(401).json({
                ok: false,
                error: {
                    code: "unauthorized",
                    message: "Missing or invalid Bearer token.",
                },
            });
            return;
        }

        const rawToken = authHeader.slice("Bearer ".length).trim();
        const verified = await verifyAccessToken(rawToken);
        if (!verified) {
            res.setHeader(
                "WWW-Authenticate",
                `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"${scopePart}`,
            );
            res.status(401).json({
                ok: false,
                error: {
                    code: "invalid_token",
                    message: "Access token is invalid, expired, or revoked.",
                },
            });
            return;
        }

        if (requiredScopes.length > 0) {
            const tokenScopeSet = new Set(verified.scopes);
            const missing = requiredScopes.filter((s) => !tokenScopeSet.has(s));
            if (missing.length > 0) {
                res.setHeader(
                    "WWW-Authenticate",
                    `Bearer error="insufficient_scope", scope="${missing.join(" ")}", resource_metadata="${resourceMetadataUrl}"`,
                );
                res.status(403).json({
                    ok: false,
                    error: {
                        code: "insufficient_scope",
                        message: `Missing required scope(s): ${missing.join(", ")}`,
                        requiredScopes: missing,
                    },
                });
                return;
            }
        }

        req.oauth = verified;
        next();
    };
}

async function verifyArbourUserJwt(
    server: ArbourServer,
    authHeader: string | undefined,
): Promise<User | null> {
    if (await Settings.get("disableAuth")) {
        const userRow = getDb().select().from(userTable).where(eq(userTable.active, true)).get();
        return userRow ? new User(userRow) : null;
    }

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return null;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
        return null;
    }
    try {
        const decoded = jwt.verify(token, server.jwtSecret) as JWTDecoded;
        const userRow = getDb()
            .select()
            .from(userTable)
            .where(and(eq(userTable.username, decoded.username), eq(userTable.active, true)))
            .get();
        if (!userRow) {
            return null;
        }
        const user = new User(userRow);
        if (decoded.h !== shake256(user.password, SHAKE256_LENGTH)) {
            return null;
        }
        return user;
    } catch {
        return null;
    }
}

function sendOAuthError(res: Response, err: unknown): void {
    if (err instanceof OAuthError) {
        res.status(err.statusCode).json({
            error: err.errorCode,
            error_description: err.message,
        });
        return;
    }
    const msg = err instanceof Error ? err.message : "OAuth server error";
    res.status(500).json({
        error: "server_error",
        error_description: msg,
    });
}

/**
 * Express router implementing OAuth 2.1 discovery, dynamic client registration,
 * PKCE authorization, token issuance/rotation, and revocation (RFC 9728/8414/7591/7009).
 */
export class OAuthRouter extends Router {
    create(_app: Express, server: ArbourServer): ExpressRouter {
        const router = express.Router();
        const jsonParser = express.json({ limit: "64kb" });
        const formParser = express.urlencoded({ extended: false, limit: "64kb" });

        // RFC 9728 Protected Resource Metadata (root and path-scoped variants)
        const makeProtectedResourceHandler =
            (resourcePath: string) => async (req: Request, res: Response) => {
                const settings = await getApiMcpSettings();
                const baseUrl = await resolvePublicBaseUrl(req, settings);
                res.json({
                    resource: `${baseUrl}${resourcePath}`,
                    authorization_servers: [baseUrl],
                    scopes_supported: settings.apiAllowedScopes,
                    bearer_methods_supported: ["header"],
                    resource_name: "Arbour",
                });
            };

        router.get(
            "/.well-known/oauth-protected-resource",
            requireApiEnabled,
            makeProtectedResourceHandler(""),
        );
        router.get(
            "/.well-known/oauth-protected-resource/mcp",
            requireApiEnabled,
            makeProtectedResourceHandler("/mcp"),
        );
        router.get(
            "/.well-known/oauth-protected-resource/api/v1",
            requireApiEnabled,
            makeProtectedResourceHandler("/api/v1"),
        );

        // RFC 8414 Authorization Server Metadata
        router.get(
            "/.well-known/oauth-authorization-server",
            requireApiEnabled,
            async (req, res) => {
                const settings = await getApiMcpSettings();
                const baseUrl = await resolvePublicBaseUrl(req, settings);
                res.json({
                    issuer: baseUrl,
                    authorization_endpoint: `${baseUrl}/oauth/authorize`,
                    token_endpoint: `${baseUrl}/oauth/token`,
                    registration_endpoint: `${baseUrl}/oauth/register`,
                    revocation_endpoint: `${baseUrl}/oauth/revoke`,
                    response_types_supported: ["code"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    token_endpoint_auth_methods_supported: ["none"],
                    code_challenge_methods_supported: ["S256"],
                    scopes_supported: settings.apiAllowedScopes,
                    resource_indicators_supported: true,
                });
            },
        );

        // RFC 7591 Dynamic Client Registration
        router.post("/oauth/register", requireApiEnabled, jsonParser, async (req, res) => {
            if ((await registerRateLimiter.removeTokens(1)) < 0) {
                res.status(429).json({
                    error: "too_many_requests",
                    error_description:
                        "Too many client registration requests, please try again later.",
                });
                return;
            }
            try {
                const body = (req.body ?? {}) as Record<string, unknown>;
                const result = registerClient({
                    clientName: typeof body.client_name === "string" ? body.client_name : undefined,
                    redirectUris: Array.isArray(body.redirect_uris)
                        ? body.redirect_uris.filter((u): u is string => typeof u === "string")
                        : [],
                });
                res.status(201).json(result);
            } catch (err) {
                sendOAuthError(res, err);
            }
        });

        // OAuth 2.1 Authorization Endpoint — validates parameters and redirects to SvelteKit consent UI
        router.get("/oauth/authorize", requireApiEnabled, async (req, res) => {
            try {
                const responseType = String(req.query.response_type ?? "");
                const clientId = String(req.query.client_id ?? "");
                const redirectUri = String(req.query.redirect_uri ?? "");
                const codeChallenge = String(req.query.code_challenge ?? "");
                const codeChallengeMethod = String(req.query.code_challenge_method ?? "");
                const scope = typeof req.query.scope === "string" ? req.query.scope : "";
                const state = typeof req.query.state === "string" ? req.query.state : "";

                if (responseType !== "code") {
                    throw new OAuthError(
                        "unsupported_response_type",
                        "Only response_type=code is supported",
                    );
                }
                const client = getClientById(clientId);
                if (!client) {
                    throw new OAuthError("invalid_client", "Unknown client_id");
                }
                if (!client.redirectUris.includes(redirectUri)) {
                    throw new OAuthError(
                        "invalid_redirect_uri",
                        "redirect_uri is not registered for this client",
                    );
                }
                if (!codeChallenge || codeChallengeMethod !== "S256") {
                    throw new OAuthError(
                        "invalid_request",
                        "PKCE with code_challenge_method=S256 is required",
                    );
                }

                const qs = new URLSearchParams({
                    client_id: clientId,
                    redirect_uri: redirectUri,
                    code_challenge: codeChallenge,
                    code_challenge_method: "S256",
                    scope,
                    state,
                });
                res.redirect(302, `/oauth/consent?${qs.toString()}`);
            } catch (err) {
                sendOAuthError(res, err);
            }
        });

        // Consent screen metadata API (called by /oauth/consent SvelteKit page)
        router.get("/oauth/consent-info", requireApiEnabled, async (req, res) => {
            try {
                const clientId = String(req.query.client_id ?? "");
                const redirectUri = String(req.query.redirect_uri ?? "");
                const scopeParam = typeof req.query.scope === "string" ? req.query.scope : "";

                const client = getClientById(clientId);
                if (!client) {
                    throw new OAuthError("invalid_client", "Unknown client_id");
                }
                if (!client.redirectUris.includes(redirectUri)) {
                    throw new OAuthError(
                        "invalid_redirect_uri",
                        "redirect_uri is not registered for this client",
                    );
                }

                const settings = await getApiMcpSettings();
                const parsedRequested = parseScopeString(scopeParam);
                // If client did not specify scopes, offer all server-allowed scopes
                const candidateScopes =
                    parsedRequested.length > 0
                        ? intersectAllowedScopes(parsedRequested, settings.apiAllowedScopes)
                        : [...settings.apiAllowedScopes];

                const redirectHost = new URL(redirectUri).host;

                res.json({
                    ok: true,
                    clientId: client.clientId,
                    clientName: client.clientName,
                    redirectUri,
                    redirectHost,
                    allowedScopes: candidateScopes.map((s) => API_SCOPE_METADATA[s]),
                    blockedScopes: parsedRequested.filter(
                        (s) => !settings.apiAllowedScopes.includes(s),
                    ),
                });
            } catch (err) {
                sendOAuthError(res, err);
            }
        });

        // Consent approval/denial endpoint (authenticated with the user's Arbour UI JWT)
        router.post(
            "/oauth/authorize/decision",
            requireApiEnabled,
            jsonParser,
            async (req, res) => {
                try {
                    // When disableAuth is active, block cross-site requests from silently minting OAuth tokens.
                    if (await Settings.get("disableAuth")) {
                        const secFetchSite = req.headers["sec-fetch-site"];
                        if (
                            typeof secFetchSite === "string" &&
                            secFetchSite !== "same-origin" &&
                            secFetchSite !== "none"
                        ) {
                            res.status(403).json({
                                ok: false,
                                error: "forbidden",
                                error_description:
                                    "Cross-site authorization decisions are not allowed.",
                            });
                            return;
                        }
                        const origin = req.headers.origin;
                        if (typeof origin === "string") {
                            const expectedOrigin = new URL(
                                await resolvePublicBaseUrl(req, await getApiMcpSettings()),
                            ).origin;
                            if (origin !== expectedOrigin) {
                                res.status(403).json({
                                    ok: false,
                                    error: "forbidden",
                                    error_description: "Origin mismatch on authorization decision.",
                                });
                                return;
                            }
                        }
                    }

                    const user = await verifyArbourUserJwt(server, req.headers.authorization);
                    if (!user) {
                        res.status(401).json({
                            ok: false,
                            error: "unauthorized",
                            error_description: "Please sign in to Arbour first.",
                        });
                        return;
                    }

                    const body = (req.body ?? {}) as Record<string, unknown>;
                    const approve = body.approve === true;
                    const clientId = String(body.client_id ?? "");
                    const redirectUri = String(body.redirect_uri ?? "");
                    const codeChallenge = String(body.code_challenge ?? "");
                    const state = typeof body.state === "string" ? body.state : "";

                    const client = getClientById(clientId);
                    if (!client || !client.redirectUris.includes(redirectUri)) {
                        throw new OAuthError(
                            "invalid_request",
                            "Invalid client_id or redirect_uri",
                        );
                    }

                    const target = new URL(redirectUri);

                    if (!approve) {
                        target.searchParams.set("error", "access_denied");
                        target.searchParams.set(
                            "error_description",
                            "User denied authorization request",
                        );
                        if (state) {
                            target.searchParams.set("state", state);
                        }
                        res.json({ ok: true, redirectUrl: target.toString() });
                        return;
                    }

                    const approvedScopes = Array.isArray(body.scopes)
                        ? parseScopeString(
                              body.scopes
                                  .filter((s): s is string => typeof s === "string")
                                  .join(" "),
                          )
                        : [];

                    const { code } = await createAuthorizationCode({
                        clientId,
                        userId: user.id,
                        redirectUri,
                        approvedScopes,
                        codeChallenge,
                    });

                    target.searchParams.set("code", code);
                    if (state) {
                        target.searchParams.set("state", state);
                    }

                    res.json({ ok: true, redirectUrl: target.toString() });
                } catch (err) {
                    sendOAuthError(res, err);
                }
            },
        );

        // OAuth 2.1 Token Endpoint
        router.post("/oauth/token", requireApiEnabled, formParser, jsonParser, async (req, res) => {
            if ((await tokenRateLimiter.removeTokens(1)) < 0) {
                res.status(429).json({
                    error: "too_many_requests",
                    error_description: "Too many token requests, please try again later.",
                });
                return;
            }
            try {
                const body = (req.body ?? {}) as Record<string, unknown>;
                const grantType = String(body.grant_type ?? "");

                res.setHeader("Cache-Control", "no-store");
                res.setHeader("Pragma", "no-cache");

                if (grantType === "authorization_code") {
                    const result = await exchangeAuthorizationCode({
                        code: String(body.code ?? ""),
                        clientId: String(body.client_id ?? ""),
                        redirectUri: String(body.redirect_uri ?? ""),
                        codeVerifier: String(body.code_verifier ?? ""),
                    });
                    res.json(result);
                    return;
                }

                if (grantType === "refresh_token") {
                    const result = await refreshAccessToken({
                        refreshToken: String(body.refresh_token ?? ""),
                        clientId: typeof body.client_id === "string" ? body.client_id : undefined,
                    });
                    res.json(result);
                    return;
                }

                throw new OAuthError(
                    "unsupported_grant_type",
                    `Unsupported grant_type '${grantType}'`,
                );
            } catch (err) {
                sendOAuthError(res, err);
            }
        });

        // RFC 7009 Token Revocation Endpoint
        router.post("/oauth/revoke", requireApiEnabled, formParser, jsonParser, (req, res) => {
            const body = (req.body ?? {}) as Record<string, unknown>;
            if (typeof body.token === "string" && body.token.trim() !== "") {
                revokeToken(body.token.trim());
            }
            res.status(200).json({ ok: true });
        });

        return router;
    }
}
