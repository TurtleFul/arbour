/**
 * Repeatable End-to-End MCP & REST API Smoke Test Suite
 *
 * Exercises OAuth 2.1 discovery, dynamic client registration, REST API, and
 * Streamable HTTP MCP tools against a running Arbour instance with Docker.
 *
 * Usage:
 *   ARBOUR_TEST_URL=http://localhost:5001 ARBOUR_ACCESS_TOKEN=<token> bun ./extra/test-mcp-e2e.ts
 *
 * Notes:
 * - Enable "API & MCP" in Settings -> API & MCP before running.
 * - Pass an OAuth Bearer access token in ARBOUR_ACCESS_TOKEN to run authenticated
 *   REST & MCP tests (without it, only unauthenticated discovery & 401 checks run).
 * - If your token includes `stacks:write` and `stacks:operate`, it will create,
 *   edit, deploy, inspect, log, stats, restart, stop, start, and down a temporary
 *   `mcp-e2e-smoke` stack (and delete it if `stacks:delete` is also granted).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE_URL = (process.env.ARBOUR_TEST_URL || "http://localhost:5001").replace(/\/+$/, "");
const ACCESS_TOKEN = process.env.ARBOUR_ACCESS_TOKEN || "";
const TEST_STACK = process.env.ARBOUR_TEST_STACK || "mcp-e2e-smoke";
const TEST_IMAGE = process.env.ARBOUR_TEST_IMAGE || "nginx:latest";

let passed = 0;
let failed = 0;

async function step(name: string, fn: () => Promise<void>) {
    const start = Date.now();
    try {
        await fn();
        passed++;
        console.log(`✓ ${name} (${Date.now() - start}ms)`);
    } catch (err) {
        failed++;
        console.error(`✗ ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

function assert(condition: unknown, msg: string): asserts condition {
    if (!condition) {
        throw new Error(msg);
    }
}

function parseToolJson(result: { content: unknown; isError?: unknown }): Record<string, unknown> {
    if (result.isError) {
        const text = (result.content as { text?: string }[])?.[0]?.text ?? "Tool returned error";
        throw new Error(text);
    }
    const text = (result.content as { text?: string }[])?.[0]?.text ?? "{}";
    return JSON.parse(text) as Record<string, unknown>;
}

async function main() {
    console.log(`Running Arbour MCP/REST E2E suite against ${BASE_URL}\n`);

    // 1. OAuth 2.1 Discovery & 401 Challenge
    await step("RFC 9728 Protected Resource Metadata (/mcp)", async () => {
        const res = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
        assert(res.status === 200, `Expected 200, got ${res.status}`);
        const json = (await res.json()) as { resource?: string; authorization_servers?: string[] };
        assert(json.resource === `${BASE_URL}/mcp`, `Unexpected resource: ${json.resource}`);
        assert(
            Array.isArray(json.authorization_servers) && json.authorization_servers.length > 0,
            "Missing authorization_servers",
        );
    });

    await step("RFC 8414 Authorization Server Metadata", async () => {
        const res = await fetch(`${BASE_URL}/.well-known/oauth-authorization-server`);
        assert(res.status === 200, `Expected 200, got ${res.status}`);
        const json = (await res.json()) as {
            code_challenge_methods_supported?: string[];
            resource_indicators_supported?: boolean;
        };
        assert(
            json.code_challenge_methods_supported?.includes("S256"),
            "Missing PKCE S256 support",
        );
        assert(
            json.resource_indicators_supported === true,
            "Missing resource_indicators_supported",
        );
    });

    await step("OpenAPI 3.1 Spec (/api/v1/openapi.json)", async () => {
        const res = await fetch(`${BASE_URL}/api/v1/openapi.json`);
        assert(res.status === 200, `Expected 200, got ${res.status}`);
        const json = (await res.json()) as { openapi?: string };
        assert(json.openapi === "3.1.0", `Unexpected OpenAPI version: ${json.openapi}`);
    });

    await step("Unauthenticated /mcp returns 401 with WWW-Authenticate", async () => {
        const res = await fetch(`${BASE_URL}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        assert(res.status === 401, `Expected 401, got ${res.status}`);
        const wwwAuth = res.headers.get("www-authenticate") ?? "";
        assert(
            wwwAuth.includes("oauth-protected-resource/mcp"),
            `Unexpected WWW-Authenticate: ${wwwAuth}`,
        );
    });

    if (!ACCESS_TOKEN) {
        console.log(
            "\nSkipping authenticated MCP lifecycle tests (set ARBOUR_ACCESS_TOKEN to run full suite).",
        );
        process.exit(failed > 0 ? 1 : 0);
    }

    // 2. Connect MCP Client over Streamable HTTP
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
        requestInit: {
            headers: {
                authorization: `Bearer ${ACCESS_TOKEN}`,
            },
        },
    });
    const client = new Client({ name: "arbour-e2e-suite", version: "1.0.0" });
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const availableTools = new Set(toolsRes.tools.map((t) => t.name));
    console.log(
        `\nConnected via MCP. Available tools (${availableTools.size}): ${Array.from(availableTools).join(", ")}\n`,
    );

    if (availableTools.has("list_hosts")) {
        await step("MCP list_hosts", async () => {
            const data = parseToolJson(
                await client.callTool({ name: "list_hosts", arguments: {} }),
            );
            const hosts = data.hosts as { id: string }[];
            assert(
                Array.isArray(hosts) && hosts.some((h) => h.id === "local"),
                "Expected 'local' host",
            );
        });
    }

    if (availableTools.has("list_stacks")) {
        await step("MCP list_stacks (local)", async () => {
            const data = parseToolJson(
                await client.callTool({ name: "list_stacks", arguments: { host: "local" } }),
            );
            assert(Array.isArray(data.stacks), "Expected stacks array");
        });
    }

    let created = false;
    if (availableTools.has("create_stack")) {
        await step(`MCP create_stack + deploy (${TEST_STACK})`, async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "create_stack",
                    arguments: {
                        host: "local",
                        name: TEST_STACK,
                        composeYAML: `services:\n  web:\n    image: ${TEST_IMAGE}\n    environment:\n      - SMOKE_ENV=\${SMOKE_ENV:-fallback}\n`,
                        composeENV: "SMOKE_ENV=initial\n",
                        deploy: true,
                    },
                }),
            );
            assert(data.deployed === true, "Expected deployed=true");
            created = true;
        });
    }

    if (created && availableTools.has("get_stack")) {
        await step("MCP get_stack (env redacted by default)", async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "get_stack",
                    arguments: { host: "local", name: TEST_STACK, includeEnv: false },
                }),
            );
            const stack = data.stack as { envRedacted?: boolean; composeENV?: string };
            assert(
                stack.envRedacted === true && stack.composeENV === undefined,
                "Expected .env to be redacted",
            );
        });

        await step("MCP get_stack_logs", async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "get_stack_logs",
                    arguments: { host: "local", name: TEST_STACK, tail: 10 },
                }),
            );
            assert(typeof data.logs === "string", "Expected logs string");
        });

        await step("MCP get_stack_stats", async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "get_stack_stats",
                    arguments: { host: "local", name: TEST_STACK },
                }),
            );
            assert(typeof data.stats === "object" && data.stats !== null, "Expected stats object");
        });

        await step("MCP inspect_container", async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "inspect_container",
                    arguments: { host: "local", container: `${TEST_STACK}-web-1` },
                }),
            );
            const insp = data.inspection as { State?: { Running?: boolean } };
            assert(insp?.State?.Running === true, "Expected container to be running");
        });
    }

    if (
        created &&
        availableTools.has("update_stack_compose") &&
        availableTools.has("deploy_stack")
    ) {
        await step("MCP update_stack_compose + deploy_stack", async () => {
            parseToolJson(
                await client.callTool({
                    name: "update_stack_compose",
                    arguments: {
                        host: "local",
                        name: TEST_STACK,
                        composeYAML: `services:\n  web:\n    image: ${TEST_IMAGE}\n    environment:\n      - SMOKE_ENV=\${SMOKE_ENV:-fallback}\n    labels:\n      - arbour.e2e=updated\n`,
                        composeENV: "SMOKE_ENV=updated\n",
                        deploy: false,
                    },
                }),
            );
            const deployRes = parseToolJson(
                await client.callTool({
                    name: "deploy_stack",
                    arguments: { host: "local", name: TEST_STACK },
                }),
            );
            assert(deployRes.action === "deploy", "Expected deploy action");
        });
    }

    if (created && availableTools.has("service_action")) {
        await step("MCP service_action (restart web)", async () => {
            parseToolJson(
                await client.callTool({
                    name: "service_action",
                    arguments: {
                        host: "local",
                        name: TEST_STACK,
                        service: "web",
                        action: "restart",
                    },
                }),
            );
        });
    }

    if (created && availableTools.has("stack_action")) {
        for (const action of ["stop", "start", "restart", "down"] as const) {
            await step(`MCP stack_action (${action})`, async () => {
                parseToolJson(
                    await client.callTool({
                        name: "stack_action",
                        arguments: { host: "local", name: TEST_STACK, action },
                    }),
                );
            });
        }
    }

    if (created && availableTools.has("get_stack_events")) {
        await step("MCP get_stack_events records trigger='mcp'", async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "get_stack_events",
                    arguments: { host: "local", name: TEST_STACK },
                }),
            );
            const events = data.events as { trigger: string }[];
            assert(
                Array.isArray(events) && events.some((e) => e.trigger === "mcp"),
                "Expected at least one event with trigger='mcp'",
            );
        });
    }

    if (created && availableTools.has("delete_stack")) {
        await step(`MCP delete_stack (${TEST_STACK})`, async () => {
            const data = parseToolJson(
                await client.callTool({
                    name: "delete_stack",
                    arguments: { host: "local", name: TEST_STACK },
                }),
            );
            assert(data.deleted === true, "Expected deleted=true");
        });
    } else if (created) {
        console.log(
            `\nNote: 'delete_stack' not granted on this token; '${TEST_STACK}' was downed but its folder remains.`,
        );
    }

    await client.close();

    console.log(`\nResult: ${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
