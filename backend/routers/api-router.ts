import express from "express";
import type { Express, Response, Router as ExpressRouter } from "express";
import type { ArbourServer } from "../arbour-server";
import type { AutoUpdateMode } from "../db/schema";
import { Router } from "../router";
import { ValidationError } from "../util-server";
import type { ServiceAction, StackAction } from "../services/stack-service";
import type {
    NotificationProviderType,
    NotificationSettingsUpdate,
} from "../../common/notifications";
import { getApiMcpSettings } from "../services/oauth-service";
import { requireApiEnabled, requireOAuthBearer, resolvePublicBaseUrl } from "./oauth-router";
import type { OAuthRequest } from "./oauth-router";

const VALID_STACK_ACTIONS = new Set<StackAction>([
    "deploy",
    "start",
    "stop",
    "restart",
    "down",
    "update",
]);
const VALID_SERVICE_ACTIONS = new Set<ServiceAction>([
    "start",
    "stop",
    "restart",
    "recreate",
    "update",
]);
const VALID_AUTO_UPDATE_MODES = new Set<AutoUpdateMode>(["disabled", "immediate", "scheduled"]);

function sendApiError(res: Response, err: unknown): void {
    if (err instanceof ValidationError) {
        res.status(400).json({
            ok: false,
            error: {
                code: "validation_error",
                message: err.message,
            },
        });
        return;
    }

    const message = err instanceof Error ? err.message : String(err);
    const lower = message.toLowerCase();
    if (
        lower.includes("not found") ||
        lower.includes("unknown host") ||
        lower.includes("does not exist")
    ) {
        res.status(404).json({
            ok: false,
            error: {
                code: "not_found",
                message,
            },
        });
        return;
    }
    if (lower.includes("already exists")) {
        res.status(409).json({
            ok: false,
            error: {
                code: "conflict",
                message,
            },
        });
        return;
    }

    res.status(500).json({
        ok: false,
        error: {
            code: "internal_error",
            message,
        },
    });
}

function buildOpenApiSpec(baseUrl: string, version: string) {
    return {
        openapi: "3.1.0",
        info: {
            title: "Arbour REST API",
            version,
            description:
                "Scoped REST API for managing Docker Compose stacks across local and remote Arbour hosts.",
        },
        servers: [{ url: `${baseUrl}/api/v1` }],
        components: {
            securitySchemes: {
                oauth2: {
                    type: "oauth2",
                    flows: {
                        authorizationCode: {
                            authorizationUrl: `${baseUrl}/oauth/authorize`,
                            tokenUrl: `${baseUrl}/oauth/token`,
                            scopes: {
                                "hosts:read": "List local and remote Arbour hosts",
                                "stacks:read":
                                    "Read stacks, compose files, logs, stats, events, and container inspect",
                                "stacks:env:read": "Read .env file contents for stacks",
                                "stacks:operate":
                                    "Start, stop, restart, down, recreate, and update stacks/services",
                                "stacks:write":
                                    "Create, edit, deploy stacks and configure auto-update",
                                "stacks:delete": "Delete stacks",
                                "notifications:read":
                                    "Read notification settings (secrets masked) and stack mute status",
                                "notifications:write":
                                    "Update notification settings, mute/unmute stacks, and send test notifications",
                            },
                        },
                    },
                },
            },
        },
        security: [{ oauth2: [] }],
        paths: {
            "/hosts": {
                get: {
                    summary: "List local and remote hosts",
                    security: [{ oauth2: ["hosts:read"] }],
                },
            },
            "/hosts/{host}/stacks": {
                get: { summary: "List stacks on a host", security: [{ oauth2: ["stacks:read"] }] },
                post: {
                    summary: "Create (and optionally deploy) a stack",
                    security: [{ oauth2: ["stacks:write"] }],
                },
            },
            "/hosts/{host}/stacks/{name}": {
                get: {
                    summary: "Get stack details (add ?includeEnv=true with stacks:env:read)",
                    security: [{ oauth2: ["stacks:read"] }],
                },
                put: {
                    summary: "Update (and optionally deploy) a stack",
                    security: [{ oauth2: ["stacks:write"] }],
                },
                delete: { summary: "Delete a stack", security: [{ oauth2: ["stacks:delete"] }] },
            },
            "/hosts/{host}/stacks/{name}/actions/{action}": {
                post: {
                    summary: "Run a stack action (deploy, start, stop, restart, down, update)",
                    security: [{ oauth2: ["stacks:operate"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/services/{service}/actions/{action}": {
                post: {
                    summary: "Run a service action (start, stop, restart, recreate, update)",
                    security: [{ oauth2: ["stacks:operate"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/logs": {
                get: {
                    summary: "Fetch bounded compose logs",
                    security: [{ oauth2: ["stacks:read"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/events": {
                get: {
                    summary: "Fetch service lifecycle event history",
                    security: [{ oauth2: ["stacks:read"] }],
                },
            },
            "/notifications/settings": {
                get: {
                    summary: "Get notification settings (secrets masked)",
                    security: [{ oauth2: ["notifications:read"] }],
                },
                put: {
                    summary: "Update notification settings",
                    security: [{ oauth2: ["notifications:write"] }],
                },
            },
            "/notifications/test": {
                post: {
                    summary: "Send a test notification to a configured provider (ntfy or webhook)",
                    security: [{ oauth2: ["notifications:write"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/notifications": {
                get: {
                    summary: "Get per-stack notification mute setting",
                    security: [{ oauth2: ["notifications:read"] }],
                },
                put: {
                    summary: "Mute or unmute notifications for a stack",
                    security: [{ oauth2: ["notifications:write"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/stats": {
                get: {
                    summary: "Fetch service CPU/memory stats",
                    security: [{ oauth2: ["stacks:read"] }],
                },
            },
            "/hosts/{host}/stacks/{name}/auto-update": {
                get: {
                    summary: "Get stack auto-update configuration",
                    security: [{ oauth2: ["stacks:read"] }],
                },
                put: {
                    summary: "Update stack auto-update configuration",
                    security: [{ oauth2: ["stacks:write"] }],
                },
            },
            "/hosts/{host}/containers/{container}/inspect": {
                get: {
                    summary: "Inspect a Docker container",
                    security: [{ oauth2: ["stacks:read"] }],
                },
            },
        },
    };
}

export class ApiRouter extends Router {
    create(_app: Express, server: ArbourServer): ExpressRouter {
        const router = express.Router();
        const jsonParser = express.json({ limit: "2mb" });

        // OpenAPI spec
        router.get("/api/v1/openapi.json", requireApiEnabled, async (req, res) => {
            const settings = await getApiMcpSettings();
            const baseUrl = await resolvePublicBaseUrl(req, settings);
            res.json(buildOpenApiSpec(baseUrl, String(server.packageJSON.version ?? "0.0.0")));
        });

        // Hosts
        router.get("/api/v1/hosts", requireOAuthBearer(["hosts:read"]), (_req, res) => {
            try {
                const hosts = server.stackService.listHosts();
                res.json({ ok: true, data: { hosts } });
            } catch (err) {
                sendApiError(res, err);
            }
        });

        // List stacks on a host
        router.get(
            "/api/v1/hosts/:host/stacks",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const stacks = await server.stackService.listStacks(host);
                    res.json({ ok: true, data: { host, stacks } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Get stack detail
        router.get(
            "/api/v1/hosts/:host/stacks/:name",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const wantEnv = req.query.includeEnv === "true" || req.query.includeEnv === "1";

                    if (wantEnv && !req.oauth?.scopes.includes("stacks:env:read")) {
                        const settings = await getApiMcpSettings();
                        const baseUrl = await resolvePublicBaseUrl(req, settings);
                        res.setHeader(
                            "WWW-Authenticate",
                            `Bearer error="insufficient_scope", scope="stacks:env:read", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
                        );
                        res.status(403).json({
                            ok: false,
                            error: {
                                code: "insufficient_scope",
                                message: "Reading .env requires the 'stacks:env:read' scope.",
                                requiredScopes: ["stacks:env:read"],
                            },
                        });
                        return;
                    }

                    const stack = await server.stackService.getStack(host, name, {
                        includeEnv: wantEnv,
                    });
                    res.json({ ok: true, data: { host, stack } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Create stack
        router.post(
            "/api/v1/hosts/:host/stacks",
            requireOAuthBearer(["stacks:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    const result = await server.stackService.saveStack(host, {
                        name: String(body.name ?? ""),
                        composeYAML: typeof body.composeYAML === "string" ? body.composeYAML : "",
                        composeENV: typeof body.composeENV === "string" ? body.composeENV : "",
                        isAdd: true,
                        deploy: body.deploy === true,
                        trigger: "api",
                    });
                    res.status(201).json({ ok: true, data: result });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Update stack
        router.put(
            "/api/v1/hosts/:host/stacks/:name",
            requireOAuthBearer(["stacks:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    if (typeof body.composeYAML !== "string") {
                        throw new ValidationError("composeYAML must be a string");
                    }
                    const result = await server.stackService.saveStack(host, {
                        name,
                        composeYAML: body.composeYAML,
                        composeENV:
                            typeof body.composeENV === "string" ? body.composeENV : undefined,
                        isAdd: false,
                        deploy: body.deploy === true,
                        trigger: "api",
                    });
                    res.json({ ok: true, data: result });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Delete stack
        router.delete(
            "/api/v1/hosts/:host/stacks/:name",
            requireOAuthBearer(["stacks:delete"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const result = await server.stackService.deleteStack(host, name);
                    res.json({ ok: true, data: { host, name, deleted: true, ...result } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Stack lifecycle actions
        router.post(
            "/api/v1/hosts/:host/stacks/:name/actions/:action",
            requireOAuthBearer(),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const action = String(req.params.action) as StackAction;

                    if (!VALID_STACK_ACTIONS.has(action)) {
                        throw new ValidationError(
                            `Unsupported stack action '${action}'. Allowed: ${Array.from(VALID_STACK_ACTIONS).join(", ")}`,
                        );
                    }

                    const requiredScope = action === "deploy" ? "stacks:write" : "stacks:operate";
                    if (!req.oauth?.scopes.includes(requiredScope)) {
                        const settings = await getApiMcpSettings();
                        const baseUrl = await resolvePublicBaseUrl(req, settings);
                        res.setHeader(
                            "WWW-Authenticate",
                            `Bearer error="insufficient_scope", scope="${requiredScope}", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
                        );
                        res.status(403).json({
                            ok: false,
                            error: {
                                code: "insufficient_scope",
                                message: `Action '${action}' requires the '${requiredScope}' scope.`,
                                requiredScopes: [requiredScope],
                            },
                        });
                        return;
                    }

                    const body = (req.body ?? {}) as Record<string, unknown>;
                    const result = await server.stackService.runStackAction(host, name, action, {
                        pruneAfterUpdate: body.pruneAfterUpdate === true,
                        pruneAllAfterUpdate: body.pruneAllAfterUpdate === true,
                        trigger: "api",
                    });
                    res.json({ ok: true, data: { host, name, action, ...result } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Service lifecycle actions
        router.post(
            "/api/v1/hosts/:host/stacks/:name/services/:service/actions/:action",
            requireOAuthBearer(["stacks:operate"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const service = decodeURIComponent(String(req.params.service));
                    const action = String(req.params.action) as ServiceAction;

                    if (!VALID_SERVICE_ACTIONS.has(action)) {
                        throw new ValidationError(
                            `Unsupported service action '${action}'. Allowed: ${Array.from(VALID_SERVICE_ACTIONS).join(", ")}`,
                        );
                    }

                    const body = (req.body ?? {}) as Record<string, unknown>;
                    const result = await server.stackService.runServiceAction(
                        host,
                        name,
                        service,
                        action,
                        {
                            pruneAfterUpdate: body.pruneAfterUpdate === true,
                            pruneAllAfterUpdate: body.pruneAllAfterUpdate === true,
                            trigger: "api",
                        },
                    );
                    res.json({ ok: true, data: { host, name, service, action, ...result } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Stack logs (bounded snapshot)
        router.get(
            "/api/v1/hosts/:host/stacks/:name/logs",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const service =
                        typeof req.query.service === "string" && req.query.service.trim() !== ""
                            ? req.query.service.trim()
                            : undefined;
                    const since =
                        typeof req.query.since === "string" && req.query.since.trim() !== ""
                            ? req.query.since.trim()
                            : undefined;
                    const tailRaw =
                        typeof req.query.tail === "string" ? Number(req.query.tail) : undefined;
                    const tail = tailRaw !== undefined && Number.isFinite(tailRaw) ? tailRaw : 100;

                    const result = await server.stackService.getStackLogs(host, name, {
                        service,
                        tail,
                        since,
                    });
                    res.json({ ok: true, data: { host, name, ...result } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Stack events
        router.get(
            "/api/v1/hosts/:host/stacks/:name/events",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const service = typeof req.query.service === "string" ? req.query.service : "";
                    const events = await server.stackService.getStackEvents(host, name, service);
                    res.json({ ok: true, data: { host, name, events } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Stack stats
        router.get(
            "/api/v1/hosts/:host/stacks/:name/stats",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const stats = await server.stackService.getStackStats(host, name);
                    res.json({ ok: true, data: { host, name, stats } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Container inspect
        router.get(
            "/api/v1/hosts/:host/containers/:container/inspect",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const container = decodeURIComponent(String(req.params.container));
                    const inspection = await server.stackService.inspectContainer(host, container);
                    res.json({ ok: true, data: { host, container, inspection } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Auto-update settings
        router.get(
            "/api/v1/hosts/:host/stacks/:name/auto-update",
            requireOAuthBearer(["stacks:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const settings = await server.stackService.getAutoUpdate(host, name);
                    res.json({ ok: true, data: { host, name, settings } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        router.put(
            "/api/v1/hosts/:host/stacks/:name/auto-update",
            requireOAuthBearer(["stacks:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    const mode = String(body.mode ?? "") as AutoUpdateMode;
                    if (!VALID_AUTO_UPDATE_MODES.has(mode)) {
                        throw new ValidationError(
                            "mode must be one of: disabled, immediate, scheduled",
                        );
                    }
                    const schedule = typeof body.schedule === "string" ? body.schedule : null;
                    await server.stackService.setAutoUpdate(host, name, { mode, schedule });
                    res.json({ ok: true, data: { host, name, settings: { mode, schedule } } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Notification settings
        router.get(
            "/api/v1/notifications/settings",
            requireOAuthBearer(["notifications:read"]),
            async (_req: OAuthRequest, res) => {
                try {
                    const settings = await server.notificationManager.getPublicSettings();
                    res.json({ ok: true, data: { settings } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        router.put(
            "/api/v1/notifications/settings",
            requireOAuthBearer(["notifications:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const body = (req.body ?? {}) as NotificationSettingsUpdate;
                    const settings = await server.notificationManager.setSettings(body);
                    res.json({ ok: true, data: { settings } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        router.post(
            "/api/v1/notifications/test",
            requireOAuthBearer(["notifications:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const body = (req.body ?? {}) as {
                        provider?: unknown;
                        settings?: NotificationSettingsUpdate;
                    };
                    if (body.provider !== "ntfy" && body.provider !== "webhook") {
                        throw new ValidationError("provider must be 'ntfy' or 'webhook'");
                    }
                    const result = await server.notificationManager.testProvider(
                        body.provider as NotificationProviderType,
                        body.settings,
                    );
                    res.status(result.ok ? 200 : 502).json({
                        ok: result.ok,
                        data: { result },
                    });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        // Per-stack notification mute settings
        router.get(
            "/api/v1/hosts/:host/stacks/:name/notifications",
            requireOAuthBearer(["notifications:read"]),
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const settings = await server.stackService.getStackNotificationSettings(
                        host,
                        name,
                    );
                    res.json({ ok: true, data: { host, name, settings } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        router.put(
            "/api/v1/hosts/:host/stacks/:name/notifications",
            requireOAuthBearer(["notifications:write"]),
            jsonParser,
            async (req: OAuthRequest, res) => {
                try {
                    const host = decodeURIComponent(String(req.params.host));
                    const name = decodeURIComponent(String(req.params.name));
                    const body = (req.body ?? {}) as Record<string, unknown>;
                    if (typeof body.muted !== "boolean") {
                        throw new ValidationError("muted must be a boolean");
                    }
                    const settings = await server.stackService.setStackNotificationSettings(
                        host,
                        name,
                        body.muted,
                    );
                    res.json({ ok: true, data: { host, name, settings } });
                } catch (err) {
                    sendApiError(res, err);
                }
            },
        );

        return router;
    }
}
