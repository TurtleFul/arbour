import express from "express";
import type { Express, Router as ExpressRouter } from "express";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { ArbourServer } from "../arbour-server";
import { Router } from "../router";
import type { ApiScope } from "../../common/api-scopes";
import { requireOAuthBearer } from "./oauth-router";
import type { OAuthRequest } from "./oauth-router";
import { ValidationError } from "../util-server";
import { log } from "../log";

class InsufficientScopeError extends Error {
    constructor(
        public readonly requiredScope: ApiScope,
        message: string,
    ) {
        super(message);
        this.name = "InsufficientScopeError";
    }
}

function formatSuccess(data: unknown) {
    return {
        content: [
            {
                type: "text" as const,
                text: JSON.stringify(data ?? { ok: true }, null, 2),
            },
        ],
    };
}

function formatError(err: unknown) {
    let status = 500;
    let code = "internal_error";
    const message = err instanceof Error ? err.message : String(err);

    if (err instanceof InsufficientScopeError) {
        status = 403;
        code = "insufficient_scope";
    } else if (err instanceof ValidationError) {
        status = 400;
        code = "validation_error";
    } else {
        const lower = message.toLowerCase();
        if (
            lower.includes("not found") ||
            lower.includes("unknown host") ||
            lower.includes("does not exist")
        ) {
            status = 404;
            code = "not_found";
        }
    }

    return {
        isError: true,
        content: [
            {
                type: "text" as const,
                text: JSON.stringify(
                    {
                        error: code,
                        status,
                        message,
                    },
                    null,
                    2,
                ),
            },
        ],
    };
}

async function runTool(fn: () => Promise<unknown> | unknown) {
    try {
        return formatSuccess(await fn());
    } catch (err) {
        return formatError(err);
    }
}

function createScopedMcpServer(server: ArbourServer, scopes: ApiScope[]): McpServer {
    const scopeSet = new Set(scopes);
    const has = (scope: ApiScope) => scopeSet.has(scope);

    const mcp = new McpServer({
        name: "arbour",
        version: String(server.packageJSON.version ?? "0.0.0"),
    });

    if (has("hosts:read")) {
        mcp.registerTool(
            "list_hosts",
            {
                title: "List Hosts",
                description:
                    "List the local Arbour host and all connected remote Arbour hosts with their online status.",
                inputSchema: {},
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async () => runTool(() => ({ hosts: server.stackService.listHosts() })),
        );

        mcp.registerResource(
            "hosts",
            "arbour://hosts",
            {
                title: "Arbour Hosts",
                description: "Local and connected remote Arbour hosts",
                mimeType: "application/json",
            },
            async (uri) => ({
                contents: [
                    {
                        uri: uri.href,
                        mimeType: "application/json",
                        text: JSON.stringify({ hosts: server.stackService.listHosts() }, null, 2),
                    },
                ],
            }),
        );
    }

    if (has("stacks:read")) {
        mcp.registerTool(
            "list_stacks",
            {
                title: "List Stacks",
                description: "List all Docker Compose stacks on a host (defaults to 'local').",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe(
                            "Host identifier ('local' or remote host endpoint from list_hosts)",
                        ),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host }) =>
                runTool(async () => ({
                    host,
                    stacks: await server.stackService.listStacks(host),
                })),
        );

        mcp.registerTool(
            "get_stack",
            {
                title: "Get Stack",
                description:
                    "Get a stack's compose.yaml, service statuses, and metadata. Set includeEnv=true to include .env (requires stacks:env:read).",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    includeEnv: z
                        .boolean()
                        .default(false)
                        .describe("Include .env file contents (requires stacks:env:read scope)"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, includeEnv }) =>
                runTool(async () => {
                    if (includeEnv && !has("stacks:env:read")) {
                        throw new InsufficientScopeError(
                            "stacks:env:read",
                            "Reading .env requires the 'stacks:env:read' scope.",
                        );
                    }
                    const stack = await server.stackService.getStack(host, name, { includeEnv });
                    return { host, stack };
                }),
        );

        mcp.registerTool(
            "get_stack_logs",
            {
                title: "Get Stack Logs",
                description:
                    "Fetch a bounded snapshot of Docker Compose logs for a stack or a specific service.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().optional().describe("Optional service name to filter logs"),
                    tail: z
                        .number()
                        .int()
                        .min(1)
                        .max(1000)
                        .default(100)
                        .describe("Number of trailing log lines (1-1000)"),
                    since: z
                        .string()
                        .optional()
                        .describe(
                            "Show logs since timestamp or relative duration (e.g. '10m', '1h')",
                        ),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, service, tail, since }) =>
                runTool(async () => {
                    const result = await server.stackService.getStackLogs(host, name, {
                        service: service?.trim() || undefined,
                        tail,
                        since: since?.trim() || undefined,
                    });
                    return { host, name, ...result };
                }),
        );

        mcp.registerTool(
            "get_stack_events",
            {
                title: "Get Stack Events",
                description:
                    "Fetch lifecycle event history (deploy, start, stop, restart, update) for a stack.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().optional().describe("Optional service name filter"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, service }) =>
                runTool(async () => ({
                    host,
                    name,
                    events: await server.stackService.getStackEvents(host, name, service ?? ""),
                })),
        );

        mcp.registerTool(
            "get_stack_stats",
            {
                title: "Get Stack Stats",
                description: "Fetch live CPU and memory usage stats for services in a stack.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name }) =>
                runTool(async () => ({
                    host,
                    name,
                    stats: await server.stackService.getStackStats(host, name),
                })),
        );

        mcp.registerTool(
            "inspect_container",
            {
                title: "Inspect Container",
                description: "Run docker inspect on a container on the specified host.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    container: z.string().min(1).describe("Container name or ID"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, container }) =>
                runTool(async () => ({
                    host,
                    container,
                    inspection: await server.stackService.inspectContainer(host, container),
                })),
        );

        mcp.registerResource(
            "stack-compose",
            new ResourceTemplate("arbour://hosts/{host}/stacks/{name}/compose.yaml", {
                list: undefined,
            }),
            {
                title: "Stack Compose File",
                description: "Compose YAML definition for a stack",
                mimeType: "text/yaml",
            },
            async (uri, variables) => {
                const host = String(variables.host ?? "local");
                const name = String(variables.name ?? "");
                const stackData = await server.stackService.getStack(host, name, {
                    includeEnv: false,
                });
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: "text/yaml",
                            text: stackData.composeYAML ?? "",
                        },
                    ],
                };
            },
        );
    }

    if (has("stacks:operate")) {
        mcp.registerTool(
            "stack_action",
            {
                title: "Stack Lifecycle Action",
                description:
                    "Run a lifecycle action on a stack: start, stop, restart, down, or update (pulls latest images and redeploys).",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    action: z
                        .enum(["start", "stop", "restart", "down", "update"])
                        .describe("Lifecycle action to perform"),
                    pruneAfterUpdate: z
                        .boolean()
                        .default(false)
                        .describe("Prune dangling images after update"),
                    pruneAllAfterUpdate: z
                        .boolean()
                        .default(false)
                        .describe("Prune all unused images after update"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, action, pruneAfterUpdate, pruneAllAfterUpdate }) =>
                runTool(async () => {
                    const result = await server.stackService.runStackAction(host, name, action, {
                        pruneAfterUpdate,
                        pruneAllAfterUpdate,
                        trigger: "mcp",
                    });
                    return { host, name, action, ...result };
                }),
        );

        mcp.registerTool(
            "service_action",
            {
                title: "Service Lifecycle Action",
                description:
                    "Run a lifecycle action on a single service inside a stack: start, stop, restart, recreate, or update.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().min(1).describe("Service name"),
                    action: z
                        .enum(["start", "stop", "restart", "recreate", "update"])
                        .describe("Action to perform on the service"),
                    pruneAfterUpdate: z
                        .boolean()
                        .default(false)
                        .describe("Prune dangling images after update"),
                    pruneAllAfterUpdate: z
                        .boolean()
                        .default(false)
                        .describe("Prune all unused images after update"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, service, action, pruneAfterUpdate, pruneAllAfterUpdate }) =>
                runTool(async () => {
                    const result = await server.stackService.runServiceAction(
                        host,
                        name,
                        service,
                        action,
                        {
                            pruneAfterUpdate,
                            pruneAllAfterUpdate,
                            trigger: "mcp",
                        },
                    );
                    return { host, name, service, action, ...result };
                }),
        );
    }

    if (has("stacks:write")) {
        mcp.registerTool(
            "create_stack",
            {
                title: "Create Stack",
                description:
                    "Create a new Docker Compose stack and optionally deploy it immediately.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z
                        .string()
                        .min(1)
                        .describe(
                            "New stack name (lowercase letters, digits, hyphens, underscores)",
                        ),
                    composeYAML: z.string().min(1).describe("Docker Compose YAML content"),
                    composeENV: z.string().optional().describe("Optional .env file content"),
                    deploy: z
                        .boolean()
                        .default(false)
                        .describe("If true, deploy immediately with docker compose up -d"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, composeYAML, composeENV, deploy }) =>
                runTool(
                    async () =>
                        await server.stackService.saveStack(host, {
                            name,
                            composeYAML,
                            composeENV: composeENV ?? "",
                            isAdd: true,
                            deploy,
                            trigger: "mcp",
                        }),
                ),
        );

        mcp.registerTool(
            "update_stack_compose",
            {
                title: "Update Stack Compose",
                description:
                    "Update an existing stack's compose.yaml (and optionally .env) and optionally deploy the changes.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Existing stack name"),
                    composeYAML: z.string().min(1).describe("Updated Docker Compose YAML content"),
                    composeENV: z
                        .string()
                        .optional()
                        .describe("Optional updated .env file content"),
                    deploy: z
                        .boolean()
                        .default(false)
                        .describe("If true, redeploy immediately after saving"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: true,
                },
            },
            async ({ host, name, composeYAML, composeENV, deploy }) =>
                runTool(
                    async () =>
                        await server.stackService.saveStack(host, {
                            name,
                            composeYAML,
                            composeENV,
                            isAdd: false,
                            deploy,
                            trigger: "mcp",
                        }),
                ),
        );

        mcp.registerTool(
            "deploy_stack",
            {
                title: "Deploy Stack",
                description: "Deploy (docker compose up -d --remove-orphans) an existing stack.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: true,
                },
            },
            async ({ host, name }) =>
                runTool(async () => {
                    const result = await server.stackService.runStackAction(host, name, "deploy", {
                        trigger: "mcp",
                    });
                    return { host, name, action: "deploy", ...result };
                }),
        );
    }

    if (has("stacks:delete")) {
        mcp.registerTool(
            "delete_stack",
            {
                title: "Delete Stack",
                description:
                    "Permanently tear down (docker compose down) and remove a stack directory. Destructive.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name to permanently delete"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: false,
                    openWorldHint: false,
                },
            },
            async ({ host, name }) =>
                runTool(async () => {
                    const result = await server.stackService.deleteStack(host, name);
                    return { host, name, deleted: true, ...result };
                }),
        );
    }

    if (has("notifications:read")) {
        mcp.registerTool(
            "get_notification_settings",
            {
                title: "Get Notification Settings",
                description:
                    "Get Arbour notification settings (ntfy, generic webhook, event toggles, cooldown) with secrets masked.",
                inputSchema: {},
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async () =>
                runTool(async () => ({
                    settings: await server.notificationManager.getPublicSettings(),
                })),
        );

        mcp.registerTool(
            "get_stack_notification_settings",
            {
                title: "Get Stack Notification Settings",
                description: "Check whether notifications are muted for a specific stack.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name }) =>
                runTool(async () => ({
                    host,
                    name,
                    settings: await server.stackService.getStackNotificationSettings(host, name),
                })),
        );
    }

    if (has("notifications:write")) {
        mcp.registerTool(
            "update_notification_settings",
            {
                title: "Update Notification Settings",
                description:
                    "Update Arbour notification settings (master toggle, cooldown, event toggles, ntfy config, webhook config). Omit secret fields to keep existing values; pass empty string to clear.",
                inputSchema: {
                    enabled: z.boolean().optional(),
                    cooldownMinutes: z.number().int().min(0).max(1440).optional(),
                    events: z
                        .object({
                            stackUpDown: z.boolean().optional(),
                            containerCrash: z.boolean().optional(),
                            containerUnhealthy: z.boolean().optional(),
                            containerRecovered: z.boolean().optional(),
                            imageUpdateAvailable: z.boolean().optional(),
                            updateSucceeded: z.boolean().optional(),
                            updateFailed: z.boolean().optional(),
                            selfUpdate: z.boolean().optional(),
                            hostStatus: z.boolean().optional(),
                        })
                        .optional(),
                    ntfy: z
                        .object({
                            enabled: z.boolean().optional(),
                            serverUrl: z.string().optional(),
                            topic: z.string().optional(),
                            authType: z.enum(["none", "token", "basic"]).optional(),
                            token: z.string().optional(),
                            username: z.string().optional(),
                            password: z.string().optional(),
                            priority: z
                                .enum(["auto", "min", "low", "default", "high", "urgent"])
                                .optional(),
                            clickBaseUrl: z.string().optional(),
                        })
                        .optional(),
                    webhook: z
                        .object({
                            enabled: z.boolean().optional(),
                            url: z.string().optional(),
                            authHeader: z.string().optional(),
                            signingSecret: z.string().optional(),
                            customHeaders: z
                                .array(
                                    z.object({
                                        name: z.string(),
                                        value: z.string(),
                                    }),
                                )
                                .optional(),
                        })
                        .optional(),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async (input) =>
                runTool(async () => ({
                    settings: await server.notificationManager.setSettings(input),
                })),
        );

        mcp.registerTool(
            "test_notification",
            {
                title: "Test Notification",
                description:
                    "Send a test notification via a configured provider ('ntfy' or 'webhook').",
                inputSchema: {
                    provider: z.enum(["ntfy", "webhook"]).describe("Provider to test"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ provider }) =>
                runTool(async () => ({
                    result: await server.notificationManager.testProvider(provider),
                })),
        );

        mcp.registerTool(
            "set_stack_notification_settings",
            {
                title: "Set Stack Notification Settings",
                description: "Mute or unmute notifications for a specific stack.",
                inputSchema: {
                    host: z
                        .string()
                        .default("local")
                        .describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    muted: z.boolean().describe("Whether notifications are muted for this stack"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, muted }) =>
                runTool(async () => ({
                    host,
                    name,
                    settings: await server.stackService.setStackNotificationSettings(
                        host,
                        name,
                        muted,
                    ),
                })),
        );
    }

    return mcp;
}

export class McpRouter extends Router {
    create(_app: Express, server: ArbourServer): ExpressRouter {
        const router = express.Router();
        const jsonParser = express.json({ limit: "2mb" });

        router.post("/mcp", requireOAuthBearer(), jsonParser, async (req: OAuthRequest, res) => {
            const scopes = req.oauth?.scopes ?? [];

            const mcp = createScopedMcpServer(server, scopes);
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true,
            });

            res.on("close", () => {
                transport.close().catch(() => undefined);
                mcp.close().catch(() => undefined);
            });

            try {
                await mcp.connect(transport);
                await transport.handleRequest(req, res, req.body);
            } catch (err) {
                log.error(
                    "mcp",
                    `MCP request error: ${err instanceof Error ? err.message : String(err)}`,
                );
                if (!res.headersSent) {
                    res.status(500).json({
                        jsonrpc: "2.0",
                        error: {
                            code: -32603,
                            message: "Internal MCP server error",
                        },
                        id: null,
                    });
                }
            }
        });

        router.get("/mcp", requireOAuthBearer(), (_req, res) => {
            res.setHeader("Allow", "POST");
            res.status(405).json({
                jsonrpc: "2.0",
                error: {
                    code: -32000,
                    message: "Method not allowed. Use POST /mcp for stateless Streamable HTTP.",
                },
                id: null,
            });
        });

        router.delete("/mcp", requireOAuthBearer(), (_req, res) => {
            res.setHeader("Allow", "POST");
            res.status(405).json({
                jsonrpc: "2.0",
                error: {
                    code: -32000,
                    message: "Method not allowed. Arbour MCP runs in stateless mode.",
                },
                id: null,
            });
        });

        return router;
    }
}
