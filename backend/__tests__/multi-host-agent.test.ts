import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { connectSocket, spawnTestServer } from "./helpers/server-harness";
import type { TestServerHandle, TestSocketClient } from "./helpers/server-harness";

interface BasicRes {
    ok: boolean;
    msg?: string;
    stack?: Record<string, unknown>;
}

describe("Multi-host agent proxying integration", () => {
    let primary: TestServerHandle;
    let agent: TestServerHandle;
    const clients: TestSocketClient[] = [];

    beforeAll(async () => {
        [primary, agent] = await Promise.all([
            spawnTestServer({ prefix: "arbour-int-primary-" }),
            spawnTestServer({ prefix: "arbour-int-agent-" }),
        ]);

        // Initialize admin user on both primary and remote agent
        const primaryInit = await connectSocket(primary.baseUrl);
        clients.push(primaryInit);
        const pSetup = await primaryInit.emitAck<BasicRes>(
            "setup",
            "primaryadmin",
            "PrimaryPass123!",
        );
        expect(pSetup.ok).toBe(true);
        primaryInit.close();

        const agentInit = await connectSocket(agent.baseUrl);
        clients.push(agentInit);
        const aSetup = await agentInit.emitAck<BasicRes>("setup", "agentadmin", "AgentPass123!");
        expect(aSetup.ok).toBe(true);
        agentInit.close();
    });

    afterAll(async () => {
        for (const c of clients) {
            c.close();
        }
        await Promise.all([primary?.stop(), agent?.stop()]);
    });

    test("registers remote agent, proxies stack CRUD to agent stacksDir, updates and removes agent", async () => {
        const client = await connectSocket(primary.baseUrl);
        clients.push(client);

        const loginRes = await client.emitAck<BasicRes>("login", {
            username: "primaryadmin",
            password: "PrimaryPass123!",
        });
        expect(loginRes.ok).toBe(true);

        // Wait for agentStatus to report online for agent.host once added
        const onlinePromise = client.waitForEvent<{ endpoint: string; status: string }>(
            "agentStatus",
            (payload) => payload.endpoint === agent.host && payload.status === "online",
            10_000,
        );

        const addRes = await client.emitAck<BasicRes>("addAgent", {
            url: agent.baseUrl,
            username: "agentadmin",
            password: "AgentPass123!",
            name: "Worker Node B",
        });
        expect(addRes.ok).toBe(true);

        const onlineStatus = await onlinePromise;
        expect(onlineStatus.status).toBe("online");

        // Proxy saveStack through primary to remote agent endpoint
        const remoteYaml = "services:\n  remote-svc:\n    image: busybox:stable\n";
        const saveRes = await client.emitAgentAck<BasicRes>(
            agent.host,
            "saveStack",
            "remote-stack",
            remoteYaml,
            "NODE=B\n",
            true,
        );
        expect(saveRes.ok).toBe(true);

        // Verify file landed ONLY in agent's stacksDir, not primary's
        expect(fs.existsSync(path.join(agent.stacksDir, "remote-stack", "compose.yaml"))).toBe(
            true,
        );
        expect(fs.existsSync(path.join(primary.stacksDir, "remote-stack"))).toBe(false);

        // Proxy getStack through primary to remote agent
        const getRes = await client.emitAgentAck<BasicRes>(agent.host, "getStack", "remote-stack");
        expect(getRes.ok).toBe(true);
        expect(getRes.stack?.name).toBe("remote-stack");
        expect(getRes.stack?.composeYAML).toBe(remoteYaml);

        // Proxy deleteStack through primary to remote agent
        const delRes = await client.emitAgentAck<BasicRes>(
            agent.host,
            "deleteStack",
            "remote-stack",
        );
        expect(delRes.ok).toBe(true);
        expect(fs.existsSync(path.join(agent.stacksDir, "remote-stack"))).toBe(false);

        // Update agent display name
        const updateRes = await client.emitAck<BasicRes>(
            "updateAgent",
            agent.baseUrl,
            "Renamed Node B",
        );
        expect(updateRes.ok).toBe(true);

        // Remove agent
        const removeRes = await client.emitAck<BasicRes>("removeAgent", agent.baseUrl);
        expect(removeRes.ok).toBe(true);

        // Proxying to an unknown/offline endpoint invokes the ack callback with ok:false instead of hanging
        const offlineRes = await client.emitAgentAck<BasicRes>(
            "nonexistent-host:9999",
            "getStack",
            "any",
        );
        expect(offlineRes.ok).toBe(false);
    });
});
