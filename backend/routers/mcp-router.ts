import express from "express";
import type { Express, Router as ExpressRouter } from "express";
import type { AddressInfo } from "node:net";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { ArbourServer } from "../arbour-server";
import { Router } from "../router";
import type { ApiScope } from "../../common/api-scopes";
import { requireOAuthBearer } from "./oauth-router";
import type { OAuthRequest } from "./oauth-router";
import { log } from "../log";

interface RestCallResult {
    ok: boolean;
    status: number;
    data?: unknown;
    error?: { code?: string; message?: string };
}

function getInternalApiOrigin(server: ArbourServer): { origin: string; isHttps: boolean } {
    const isHttps = Boolean(server.config.sslKey && server.config.sslCert);
    const addr = server.httpServer.address();
    let port = server.config.port || 5001;
    if (addr && typeof addr === "object") {
        port = (addr as AddressInfo).port;
    }
    return {
        origin: `${isHttps ? "https" : "http"}://127.0.0.1:${port}`,
        isHttps,
    };
}

async function callRestApi(
    server: ArbourServer,
    authHeader: string,
    method: string,
    apiPath: string,
    body?: unknown
): Promise<RestCallResult> {
    const { origin, isHttps } = getInternalApiOrigin(server);
    const url = `${origin}/api/v1${apiPath}`;

    const headers: Record<string, string> = {
        authorization: authHeader,
        "x-arbour-trigger": "mcp",
        accept: "application/json",
    };
    if (body !== undefined) {
        headers["content-type"] = "application/json";
    }

    const fetchOptions: RequestInit & { tls?: { rejectUnauthorized: boolean } } = {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    if (isHttps) {
        fetchOptions.tls = { rejectUnauthorized: false };
    }

    const response = await fetch(url, fetchOptions);
    const parsed = await response.json().catch(() => ({})) as { ok?: boolean; data?: unknown; error?: { code?: string; message?: string } };
    return {
        ok: response.ok && parsed.ok !== false,
        status: response.status,
        data: parsed.data,
        error: parsed.error,
    };
}

function formatToolResult(res: RestCallResult) {
    if (!res.ok) {
        return {
            isError: true,
            content: [
                {
                    type: "text" as const,
                    text: JSON.stringify({
                        error: res.error?.code ?? "request_failed",
                        status: res.status,
                        message: res.error?.message ?? "Request failed",
                    }, null, 2),
                },
            ],
        };
    }
    return {
        content: [
            {
                type: "text" as const,
                text: JSON.stringify(res.data ?? { ok: true }, null, 2),
            },
        ],
    };
}

function createScopedMcpServer(server: ArbourServer, authHeader: string, scopes: ApiScope[]): McpServer {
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
                description: "List the local Arbour host and all connected remote Arbour hosts with their online status.",
                inputSchema: {},
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async () => formatToolResult(await callRestApi(server, authHeader, "GET", "/hosts"))
        );

        mcp.registerResource(
            "hosts",
            "arbour://hosts",
            {
                title: "Arbour Hosts",
                description: "Local and connected remote Arbour hosts",
                mimeType: "application/json",
            },
            async (uri) => {
                const res = await callRestApi(server, authHeader, "GET", "/hosts");
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: "application/json",
                            text: JSON.stringify(res.data ?? {}, null, 2),
                        },
                    ],
                };
            }
        );
    }

    if (has("stacks:read")) {
        mcp.registerTool(
            "list_stacks",
            {
                title: "List Stacks",
                description: "List all Docker Compose stacks on a host (defaults to 'local').",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint from list_hosts)"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host }) => formatToolResult(
                await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks`)
            )
        );

        mcp.registerTool(
            "get_stack",
            {
                title: "Get Stack",
                description: "Get a stack's compose.yaml, service statuses, and metadata. Set includeEnv=true to include .env (requires stacks:env:read).",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    includeEnv: z.boolean().default(false).describe("Include .env file contents (requires stacks:env:read scope)"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, includeEnv }) => {
                const qs = includeEnv ? "?includeEnv=true" : "";
                return formatToolResult(
                    await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}${qs}`)
                );
            }
        );

        mcp.registerTool(
            "get_stack_logs",
            {
                title: "Get Stack Logs",
                description: "Fetch a bounded snapshot of Docker Compose logs for a stack or a specific service.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().optional().describe("Optional service name to filter logs"),
                    tail: z.number().int().min(1).max(1000).default(100).describe("Number of trailing log lines (1-1000)"),
                    since: z.string().optional().describe("Show logs since timestamp or relative duration (e.g. '10m', '1h')"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, service, tail, since }) => {
                const params = new URLSearchParams({ tail: String(tail) });
                if (service) {
                    params.set("service", service);
                }
                if (since) {
                    params.set("since", since);
                }
                return formatToolResult(
                    await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/logs?${params.toString()}`)
                );
            }
        );

        mcp.registerTool(
            "get_stack_events",
            {
                title: "Get Stack Events",
                description: "Fetch lifecycle event history (deploy, start, stop, restart, update) for a stack.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().optional().describe("Optional service name filter"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name, service }) => {
                const qs = service ? `?service=${encodeURIComponent(service)}` : "";
                return formatToolResult(
                    await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/events${qs}`)
                );
            }
        );

        mcp.registerTool(
            "get_stack_stats",
            {
                title: "Get Stack Stats",
                description: "Fetch live CPU and memory usage stats for services in a stack.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, name }) => formatToolResult(
                await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/stats`)
            )
        );

        mcp.registerTool(
            "inspect_container",
            {
                title: "Inspect Container",
                description: "Run docker inspect on a container on the specified host.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    container: z.string().min(1).describe("Container name or ID"),
                },
                annotations: {
                    readOnlyHint: true,
                    idempotentHint: true,
                    openWorldHint: false,
                },
            },
            async ({ host, container }) => formatToolResult(
                await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/containers/${encodeURIComponent(container)}/inspect`)
            )
        );

        mcp.registerResource(
            "stack-compose",
            new ResourceTemplate("arbour://hosts/{host}/stacks/{name}/compose.yaml", { list: undefined }),
            {
                title: "Stack Compose File",
                description: "Compose YAML definition for a stack",
                mimeType: "text/yaml",
            },
            async (uri, variables) => {
                const host = String(variables.host ?? "local");
                const name = String(variables.name ?? "");
                const res = await callRestApi(server, authHeader, "GET", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}`);
                const stackData = (res.data as { stack?: { composeYAML?: string } } | undefined)?.stack;
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: "text/yaml",
                            text: stackData?.composeYAML ?? "",
                        },
                    ],
                };
            }
        );
    }

    if (has("stacks:operate")) {
        mcp.registerTool(
            "stack_action",
            {
                title: "Stack Lifecycle Action",
                description: "Run a lifecycle action on a stack: start, stop, restart, down, or update (pulls latest images and redeploys).",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    action: z.enum([ "start", "stop", "restart", "down", "update" ]).describe("Lifecycle action to perform"),
                    pruneAfterUpdate: z.boolean().default(false).describe("Prune dangling images after update"),
                    pruneAllAfterUpdate: z.boolean().default(false).describe("Prune all unused images after update"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, action, pruneAfterUpdate, pruneAllAfterUpdate }) => formatToolResult(
                await callRestApi(
                    server,
                    authHeader,
                    "POST",
                    `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/actions/${action}`,
                    { pruneAfterUpdate,
                        pruneAllAfterUpdate }
                )
            )
        );

        mcp.registerTool(
            "service_action",
            {
                title: "Service Lifecycle Action",
                description: "Run a lifecycle action on a single service inside a stack: start, stop, restart, recreate, or update.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                    service: z.string().min(1).describe("Service name"),
                    action: z.enum([ "start", "stop", "restart", "recreate", "update" ]).describe("Action to perform on the service"),
                    pruneAfterUpdate: z.boolean().default(false).describe("Prune dangling images after update"),
                    pruneAllAfterUpdate: z.boolean().default(false).describe("Prune all unused images after update"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, service, action, pruneAfterUpdate, pruneAllAfterUpdate }) => formatToolResult(
                await callRestApi(
                    server,
                    authHeader,
                    "POST",
                    `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/services/${encodeURIComponent(service)}/actions/${action}`,
                    { pruneAfterUpdate,
                        pruneAllAfterUpdate }
                )
            )
        );
    }

    if (has("stacks:write")) {
        mcp.registerTool(
            "create_stack",
            {
                title: "Create Stack",
                description: "Create a new Docker Compose stack and optionally deploy it immediately.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("New stack name (lowercase letters, digits, hyphens, underscores)"),
                    composeYAML: z.string().min(1).describe("Docker Compose YAML content"),
                    composeENV: z.string().optional().describe("Optional .env file content"),
                    deploy: z.boolean().default(false).describe("If true, deploy immediately with docker compose up -d"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: true,
                },
            },
            async ({ host, name, composeYAML, composeENV, deploy }) => formatToolResult(
                await callRestApi(
                    server,
                    authHeader,
                    "POST",
                    `/hosts/${encodeURIComponent(host)}/stacks`,
                    { name,
                        composeYAML,
                        composeENV,
                        deploy }
                )
            )
        );

        mcp.registerTool(
            "update_stack_compose",
            {
                title: "Update Stack Compose",
                description: "Update an existing stack's compose.yaml (and optionally .env) and optionally deploy the changes.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Existing stack name"),
                    composeYAML: z.string().min(1).describe("Updated Docker Compose YAML content"),
                    composeENV: z.string().optional().describe("Optional updated .env file content"),
                    deploy: z.boolean().default(false).describe("If true, redeploy immediately after saving"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: true,
                },
            },
            async ({ host, name, composeYAML, composeENV, deploy }) => formatToolResult(
                await callRestApi(
                    server,
                    authHeader,
                    "PUT",
                    `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}`,
                    { composeYAML,
                        composeENV,
                        deploy }
                )
            )
        );

        mcp.registerTool(
            "deploy_stack",
            {
                title: "Deploy Stack",
                description: "Deploy (docker compose up -d --remove-orphans) an existing stack.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: true,
                },
            },
            async ({ host, name }) => formatToolResult(
                await callRestApi(
                    server,
                    authHeader,
                    "POST",
                    `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}/actions/deploy`,
                    {}
                )
            )
        );
    }

    if (has("stacks:delete")) {
        mcp.registerTool(
            "delete_stack",
            {
                title: "Delete Stack",
                description: "Permanently tear down (docker compose down) and remove a stack directory. Destructive.",
                inputSchema: {
                    host: z.string().default("local").describe("Host identifier ('local' or remote host endpoint)"),
                    name: z.string().min(1).describe("Stack name to permanently delete"),
                },
                annotations: {
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: false,
                    openWorldHint: false,
                },
            },
            async ({ host, name }) => formatToolResult(
                await callRestApi(server, authHeader, "DELETE", `/hosts/${encodeURIComponent(host)}/stacks/${encodeURIComponent(name)}`)
            )
        );
    }

    return mcp;
}

export class McpRouter extends Router {
    create(_app: Express, server: ArbourServer): ExpressRouter {
        const router = express.Router();
        const jsonParser = express.json({ limit: "2mb" });

        router.post("/mcp", requireOAuthBearer(), jsonParser, async (req: OAuthRequest, res) => {
            const authHeader = req.headers.authorization ?? "";
            const scopes = req.oauth?.scopes ?? [];

            const mcp = createScopedMcpServer(server, authHeader, scopes);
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
                log.error("mcp", `MCP request error: ${err instanceof Error ? err.message : String(err)}`);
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
                    message: "Method not allowed. Stateless MCP server does not use sessions.",
                },
                id: null,
            });
        });

        return router;
    }
}
