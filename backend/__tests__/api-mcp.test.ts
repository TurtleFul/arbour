import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { initDb, closeDb } from "../db/index";
import { runMigrations } from "./helpers";
import { Settings } from "../settings";
import type { ArbourServer } from "../arbour-server";
import { OAuthRouter } from "../routers/oauth-router";
import { ApiRouter } from "../routers/api-router";
import { McpRouter } from "../routers/mcp-router";
import { NotificationManager } from "../notifications/notification-manager";
import {
    createAuthorizationCode,
    exchangeAuthorizationCode,
    registerClient,
    setApiMcpSettings,
} from "../services/oauth-service";
import type { ApiScope } from "../../common/api-scopes";

let httpServer: http.Server;
let baseUrl: string;
let lastTrigger: string | undefined;

function createMockServer(): ArbourServer {
    const app = express();
    const srv = http.createServer(app);

    const mockServer = {
        app,
        httpServer: srv,
        jwtSecret: "test-jwt-secret",
        config: { port: 0 },
        packageJSON: { version: "0.7.0" },
        stackService: {
            listHosts: () => [
                {
                    id: "local",
                    endpoint: "",
                    name: "Local",
                    url: "",
                    isLocal: true,
                    status: "online",
                },
                {
                    id: "10.0.0.2:5001",
                    endpoint: "10.0.0.2:5001",
                    name: "Homelab Node",
                    url: "http://10.0.0.2:5001",
                    isLocal: false,
                    status: "online",
                },
            ],
            listStacks: async (host: string) => [
                {
                    name: host === "local" ? "nginx" : "caddy",
                    status: 3,
                    endpoint: host === "local" ? "" : host,
                    isManagedByArbour: true,
                },
            ],
            getStack: async (_host: string, name: string, opts: { includeEnv: boolean }) => ({
                name,
                composeYAML: "services:\n  web:\n    image: nginx:alpine\n",
                ...(opts.includeEnv ? { composeENV: "SECRET=123" } : {}),
                envRedacted: !opts.includeEnv,
            }),
            runStackAction: async (
                _host: string,
                _name: string,
                _action: string,
                opts: { trigger?: string },
            ) => {
                lastTrigger = opts.trigger;
                return { execResult: { exitCode: 0, stdout: "ok", stderr: "", durationMs: 12 } };
            },
            deleteStack: async () => ({
                execResult: { exitCode: 0, stdout: "deleted", stderr: "", durationMs: 10 },
            }),
            getStackNotificationSettings: async (_host: string, name: string) =>
                mockServer.notificationManager.getStackSettings(name),
            setStackNotificationSettings: async (_host: string, name: string, muted: boolean) =>
                mockServer.notificationManager.setStackMuted(name, muted),
        },
        hostPool: {
            listHosts: () => [
                {
                    id: "local",
                    endpoint: "",
                    name: "Local",
                    url: "",
                    isLocal: true,
                    status: "online",
                },
            ],
            startNotificationMonitoring: () => {},
            stopNotificationMonitoring: () => {},
        },
    } as unknown as ArbourServer;

    mockServer.notificationManager = new NotificationManager(mockServer, {
        dockerMonitorOptions: {
            spawnProcess: () => ({
                stdout: null,
                exited: new Promise<number>(() => {}),
                kill: () => {},
            }),
        },
    });

    app.use(new OAuthRouter().create(app, mockServer));
    app.use(new ApiRouter().create(app, mockServer));
    app.use(new McpRouter().create(app, mockServer));

    return mockServer;
}

async function mintAccessToken(scopes: ApiScope[]): Promise<string> {
    const client = registerClient({
        clientName: "Test Agent",
        redirectUris: ["http://127.0.0.1:4321/cb"],
    });
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const { code } = await createAuthorizationCode({
        clientId: client.client_id,
        userId: 1,
        redirectUri: "http://127.0.0.1:4321/cb",
        approvedScopes: scopes,
        codeChallenge: challenge,
    });
    const tokens = await exchangeAuthorizationCode({
        code,
        clientId: client.client_id,
        redirectUri: "http://127.0.0.1:4321/cb",
        codeVerifier: verifier,
    });
    return tokens.access_token;
}

beforeAll(async () => {
    const db = initDb(":memory:");
    runMigrations(db.$client);
    db.$client.run(
        "INSERT INTO user (id, username, password, active) VALUES (1, 'admin', 'hash', 1)",
    );
    const mock = createMockServer();
    httpServer = mock.httpServer;
    await new Promise<void>((resolve) => {
        httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    Settings.stopCacheCleaner();
    Settings.cacheList = {};
    closeDb();
});

beforeEach(() => {
    lastTrigger = undefined;
    Settings.cacheList = {};
});

describe("Opt-in feature gate", () => {
    test("returns 404 on discovery, REST API, and MCP when disabled", async () => {
        await setApiMcpSettings({ apiMcpEnabled: false });

        const paths = [
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-authorization-server",
            "/api/v1/openapi.json",
            "/api/v1/hosts",
        ];
        for (const p of paths) {
            const res = await fetch(`${baseUrl}${p}`);
            expect(res.status).toBe(404);
        }

        const mcpRes = await fetch(`${baseUrl}/mcp`, { method: "POST" });
        expect(mcpRes.status).toBe(404);
    });
});

describe("REST API & OAuth 2.1 enforcement", () => {
    test("serves OAuth discovery and OpenAPI metadata when enabled", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read", "stacks:read", "stacks:operate"],
        });

        const prm = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
        expect(prm.status).toBe(200);
        const prmJson = (await prm.json()) as { resource: string; scopes_supported: string[] };
        expect(prmJson.resource).toBe(baseUrl);
        expect(prmJson.scopes_supported).toContain("hosts:read");

        const asm = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
        expect(asm.status).toBe(200);
        const asmJson = (await asm.json()) as { code_challenge_methods_supported: string[] };
        expect(asmJson.code_challenge_methods_supported).toEqual(["S256"]);

        const spec = await fetch(`${baseUrl}/api/v1/openapi.json`);
        expect(spec.status).toBe(200);
    });

    test("returns 401 with WWW-Authenticate challenge when unauthenticated", async () => {
        await setApiMcpSettings({ apiMcpEnabled: true });
        const res = await fetch(`${baseUrl}/api/v1/hosts`);
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain("oauth-protected-resource");
    });

    test("enforces scopes, .env redaction, and multi-host routing", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read", "stacks:read", "stacks:env:read", "stacks:operate"],
        });

        const readToken = await mintAccessToken(["hosts:read", "stacks:read"]);

        // List hosts
        const hostsRes = await fetch(`${baseUrl}/api/v1/hosts`, {
            headers: { authorization: `Bearer ${readToken}` },
        });
        expect(hostsRes.status).toBe(200);
        const hostsBody = (await hostsRes.json()) as {
            ok: boolean;
            data: { hosts: { id: string }[] };
        };
        expect(hostsBody.data.hosts.map((h) => h.id)).toEqual(["local", "10.0.0.2:5001"]);

        // List stacks on remote host
        const remoteStacks = await fetch(
            `${baseUrl}/api/v1/hosts/${encodeURIComponent("10.0.0.2:5001")}/stacks`,
            {
                headers: { authorization: `Bearer ${readToken}` },
            },
        );
        expect(remoteStacks.status).toBe(200);
        const remoteBody = (await remoteStacks.json()) as { data: { stacks: { name: string }[] } };
        expect(remoteBody.data.stacks[0].name).toBe("caddy");

        // Get stack omits .env by default
        const stackRes = await fetch(`${baseUrl}/api/v1/hosts/local/stacks/nginx`, {
            headers: { authorization: `Bearer ${readToken}` },
        });
        expect(stackRes.status).toBe(200);
        const stackBody = (await stackRes.json()) as {
            data: { stack: { envRedacted: boolean; composeENV?: string } };
        };
        expect(stackBody.data.stack.envRedacted).toBe(true);
        expect(stackBody.data.stack.composeENV).toBeUndefined();

        // Requesting ?includeEnv=true without stacks:env:read returns 403 insufficient_scope
        const envForbidden = await fetch(
            `${baseUrl}/api/v1/hosts/local/stacks/nginx?includeEnv=true`,
            {
                headers: { authorization: `Bearer ${readToken}` },
            },
        );
        expect(envForbidden.status).toBe(403);
        expect(envForbidden.headers.get("www-authenticate")).toContain("stacks:env:read");

        // Restarting without stacks:operate returns 403
        const opForbidden = await fetch(
            `${baseUrl}/api/v1/hosts/local/stacks/nginx/actions/restart`,
            {
                method: "POST",
                headers: { authorization: `Bearer ${readToken}` },
            },
        );
        expect(opForbidden.status).toBe(403);
    });

    test("ignores X-Forwarded-Host when trustProxy is disabled and blocks cross-site disableAuth consent", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read"],
        });

        // Spoofed X-Forwarded-Host must be ignored when trustProxy is off
        const metaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
            headers: {
                "x-forwarded-host": "evil.example.com",
                "x-forwarded-proto": "https",
            },
        });
        expect(metaRes.status).toBe(200);
        const meta = (await metaRes.json()) as { issuer: string };
        expect(meta.issuer).not.toContain("evil.example.com");

        // Enable disableAuth and verify cross-site POST to /oauth/authorize/decision is blocked
        await Settings.set("disableAuth", true, "general");
        const csrfRes = await fetch(`${baseUrl}/oauth/authorize/decision`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "sec-fetch-site": "cross-site",
                origin: "https://evil.example.com",
            },
            body: JSON.stringify({ approve: true }),
        });
        expect(csrfRes.status).toBe(403);
        await Settings.set("disableAuth", false, "general");
    });
});

describe("MCP Streamable HTTP layer", () => {
    test("filters tools by OAuth scope and delegates calls through REST API with mcp trigger", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["hosts:read", "stacks:read", "stacks:operate"],
        });

        const token = await mintAccessToken(["hosts:read", "stacks:read", "stacks:operate"]);

        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
            requestInit: {
                headers: {
                    authorization: `Bearer ${token}`,
                },
            },
        });
        const client = new Client({ name: "test-mcp-client", version: "1.0.0" });
        await client.connect(transport);

        const tools = await client.listTools();
        const toolNames = tools.tools.map((t) => t.name);
        expect(toolNames).toContain("list_hosts");
        expect(toolNames).toContain("list_stacks");
        expect(toolNames).toContain("stack_action");
        // Write and delete tools must not be exposed when not granted
        expect(toolNames).not.toContain("create_stack");
        expect(toolNames).not.toContain("delete_stack");

        // Call list_hosts
        const hostsResult = await client.callTool({ name: "list_hosts", arguments: {} });
        const hostsText = (hostsResult.content as { type: string; text: string }[])[0].text;
        expect(hostsText).toContain("Homelab Node");

        // Call stack_action and confirm trigger is recorded as "mcp"
        const restartResult = await client.callTool({
            name: "stack_action",
            arguments: { host: "local", name: "nginx", action: "restart" },
        });
        expect(restartResult.isError).toBeFalsy();
        expect(lastTrigger).toBe("mcp");

        // External REST callers cannot spoof x-arbour-trigger: mcp
        const restRestart = await fetch(
            `${baseUrl}/api/v1/hosts/local/stacks/nginx/actions/restart`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-arbour-trigger": "mcp",
                },
            },
        );
        expect(restRestart.status).toBe(200);
        expect(lastTrigger).toBe("api");

        await client.close();
    });

    test("exposes notification REST API and MCP tools with proper scope enforcement and secret masking", async () => {
        await setApiMcpSettings({
            apiMcpEnabled: true,
            apiAllowedScopes: ["notifications:read", "notifications:write"],
        });

        const readOnlyToken = await mintAccessToken(["notifications:read"]);
        const rwToken = await mintAccessToken(["notifications:read", "notifications:write"]);

        // Read-only token can read settings, cannot update
        const getRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
            headers: { authorization: `Bearer ${readOnlyToken}` },
        });
        expect(getRes.status).toBe(200);
        const getJson = (await getRes.json()) as {
            ok: boolean;
            data: { settings: { enabled: boolean } };
        };
        expect(getJson.ok).toBe(true);
        expect(getJson.data.settings.enabled).toBe(false);

        const forbiddenPut = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
            method: "PUT",
            headers: {
                authorization: `Bearer ${readOnlyToken}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ enabled: true }),
        });
        expect(forbiddenPut.status).toBe(403);

        // Read-write token can update notification settings and secrets stay masked
        const putRes = await fetch(`${baseUrl}/api/v1/notifications/settings`, {
            method: "PUT",
            headers: {
                authorization: `Bearer ${rwToken}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                enabled: true,
                cooldownMinutes: 7,
                ntfy: {
                    enabled: true,
                    serverUrl: "https://ntfy.sh",
                    topic: "api-test-topic",
                    authType: "token",
                    token: "tk_api_secret",
                },
            }),
        });
        expect(putRes.status).toBe(200);
        const putJson = (await putRes.json()) as {
            ok: boolean;
            data: { settings: { ntfy: Record<string, unknown> } };
        };
        expect(putJson.data.settings.ntfy.hasToken).toBe(true);
        expect(putJson.data.settings.ntfy.token).toBeUndefined();

        // Per-stack mute REST endpoints
        const mutePut = await fetch(`${baseUrl}/api/v1/hosts/local/stacks/nginx/notifications`, {
            method: "PUT",
            headers: {
                authorization: `Bearer ${rwToken}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ muted: true }),
        });
        expect(mutePut.status).toBe(200);

        const muteGet = await fetch(`${baseUrl}/api/v1/hosts/local/stacks/nginx/notifications`, {
            headers: { authorization: `Bearer ${readOnlyToken}` },
        });
        expect(muteGet.status).toBe(200);
        const muteJson = (await muteGet.json()) as {
            data: { settings: { muted: boolean } };
        };
        expect(muteJson.data.settings.muted).toBe(true);

        // MCP tools exposed for notifications:read + notifications:write
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${rwToken}` } },
        });
        const mcpClient = new Client({ name: "notif-mcp-client", version: "1.0.0" });
        await mcpClient.connect(transport);

        const tools = await mcpClient.listTools();
        const names = tools.tools.map((t) => t.name);
        expect(names).toContain("get_notification_settings");
        expect(names).toContain("update_notification_settings");
        expect(names).toContain("test_notification");
        expect(names).toContain("get_stack_notification_settings");
        expect(names).toContain("set_stack_notification_settings");

        const mcpGet = await mcpClient.callTool({
            name: "get_notification_settings",
            arguments: {},
        });
        const mcpGetText = (mcpGet.content as { type: string; text: string }[])[0].text;
        expect(mcpGetText).toContain("api-test-topic");
        expect(mcpGetText).not.toContain("tk_api_secret");

        const mcpUnmute = await mcpClient.callTool({
            name: "set_stack_notification_settings",
            arguments: { host: "local", name: "nginx", muted: false },
        });
        expect(mcpUnmute.isError).toBeFalsy();

        await mcpClient.close();
    });
});
