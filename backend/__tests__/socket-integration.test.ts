import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { connectSocket, spawnTestServer } from "./helpers/server-harness";
import type { TestServerHandle, TestSocketClient } from "./helpers/server-harness";

interface BasicRes {
    ok: boolean;
    msg?: string;
    token?: string;
    data?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    stack?: Record<string, unknown>;
}

describe("Socket.IO protocol & fake-Docker integration", () => {
    let server: TestServerHandle;
    const clients: TestSocketClient[] = [];

    const openClient = async () => {
        const c = await connectSocket(server.baseUrl);
        clients.push(c);
        return c;
    };

    beforeAll(async () => {
        server = await spawnTestServer({ prefix: "arbour-int-socket-" });
    });

    afterAll(async () => {
        for (const c of clients) {
            c.close();
        }
        if (server) {
            await server.stop();
        }
    });

    test("auth lifecycle: needSetup -> guard unauth -> setup -> login & loginByToken", async () => {
        const client = await openClient();

        // 1. Fresh server requires setup
        const needSetup = await new Promise<boolean>((resolve) => {
            client.socket.emit("needSetup", (val: boolean) => resolve(val));
        });
        expect(needSetup).toBe(true);

        // 2. Unauthenticated client is rejected from protected handlers
        const unauthSettings = await client.emitAck<BasicRes>("getSettings");
        expect(unauthSettings.ok).toBe(false);

        // AgentProxySocketHandler silently drops unauthenticated `agent` events without mutating disk
        client.socket.emit(
            "agent",
            "",
            "saveStack",
            "blocked-stack",
            "services:\n  app:\n    image: alpine\n",
            "",
            true,
        );
        await Bun.sleep(150);
        expect(fs.existsSync(path.join(server.stacksDir, "blocked-stack"))).toBe(false);

        // 3. Complete setup
        const setupRes = await client.emitAck<BasicRes>("setup", "admin", "IntTestPass123!");
        expect(setupRes.ok).toBe(true);

        // 4. Subsequent needSetup is false
        const needSetupAfter = await new Promise<boolean>((resolve) => {
            client.socket.emit("needSetup", (val: boolean) => resolve(val));
        });
        expect(needSetupAfter).toBe(false);

        // 5. Fresh socket rejects bad password and accepts valid login
        const client2 = await openClient();
        const badLogin = await client2.emitAck<BasicRes>("login", {
            username: "admin",
            password: "WrongPassword!",
        });
        expect(badLogin.ok).toBe(false);

        const goodLogin = await client2.emitAck<BasicRes>("login", {
            username: "admin",
            password: "IntTestPass123!",
        });
        expect(goodLogin.ok).toBe(true);
        expect(typeof goodLogin.token).toBe("string");

        // 6. Fresh socket can authenticate via loginByToken
        const client3 = await openClient();
        const tokenLogin = await client3.emitAck<BasicRes>("loginByToken", goodLogin.token);
        expect(tokenLogin.ok).toBe(true);
    });

    test("stack CRUD, path traversal validation, and fake-Docker deploy error propagation", async () => {
        const client = await openClient();
        const loginRes = await client.emitAck<BasicRes>("login", {
            username: "admin",
            password: "IntTestPass123!",
        });
        expect(loginRes.ok).toBe(true);

        // 1. Reject invalid stack names (path traversal)
        const badNameRes = await client.emitAgentAck<BasicRes>(
            "",
            "saveStack",
            "../escape",
            "services:\n  web:\n    image: alpine\n",
            "",
            true,
        );
        expect(badNameRes.ok).toBe(false);

        // 2. Save a valid stack
        const yaml = "services:\n  web:\n    image: busybox:stable\n";
        const saveRes = await client.emitAgentAck<BasicRes>(
            "",
            "saveStack",
            "alpha-app",
            yaml,
            "FOO=bar\n",
            true,
        );
        expect(saveRes.ok).toBe(true);
        expect(fs.existsSync(path.join(server.stacksDir, "alpha-app", "compose.yaml"))).toBe(true);
        expect(fs.readFileSync(path.join(server.stacksDir, "alpha-app", ".env"), "utf-8")).toBe(
            "FOO=bar\n",
        );

        // 3. Read back via getStack
        const getRes = await client.emitAgentAck<BasicRes>("", "getStack", "alpha-app");
        expect(getRes.ok).toBe(true);
        expect(getRes.stack?.name).toBe("alpha-app");
        expect(getRes.stack?.composeYAML).toBe(yaml);
        expect(getRes.stack?.composeENV).toBe("FOO=bar\n");

        // 4. Deploy fails cleanly when fake docker returns non-zero exit code
        server.fakeDocker.setRules([
            {
                match: "compose up",
                exitCode: 1,
                stderr: "simulated daemon error\n",
            },
        ]);
        const failDeploy = await client.emitAgentAck<BasicRes>(
            "",
            "deployStack",
            "alpha-app",
            yaml,
            "FOO=bar\n",
            false,
        );
        expect(failDeploy.ok).toBe(false);

        // 5. Deploy succeeds when fake docker returns 0
        server.fakeDocker.setRules([]);
        server.fakeDocker.clearInvocations();
        const okDeploy = await client.emitAgentAck<BasicRes>(
            "",
            "deployStack",
            "alpha-app",
            yaml,
            "FOO=bar\n",
            false,
        );
        expect(okDeploy.ok).toBe(true);
        const invocations = server.fakeDocker.getInvocations();
        expect(invocations.some((args) => args.includes("compose") && args.includes("up"))).toBe(
            true,
        );

        // 6. Delete removes stack directory
        const delRes = await client.emitAgentAck<BasicRes>("", "deleteStack", "alpha-app");
        expect(delRes.ok).toBe(true);
        expect(fs.existsSync(path.join(server.stacksDir, "alpha-app"))).toBe(false);
    });

    test("settings & API/MCP Socket.IO handlers persist values", async () => {
        const client = await openClient();
        const loginRes = await client.emitAck<BasicRes>("login", {
            username: "admin",
            password: "IntTestPass123!",
        });
        expect(loginRes.ok).toBe(true);

        const setSettingsRes = await client.emitAck<BasicRes>(
            "setSettings",
            { primaryHostname: "int.arbour.test" },
            "IntTestPass123!",
        );
        expect(setSettingsRes.ok).toBe(true);

        const getSettingsRes = await client.emitAck<BasicRes>("getSettings");
        expect(getSettingsRes.ok).toBe(true);
        expect(getSettingsRes.data?.primaryHostname).toBe("int.arbour.test");

        const setApiRes = await client.emitAck<BasicRes>("setApiMcpSettings", {
            apiMcpEnabled: true,
            apiExternalUrl: "https://arbour.example.test",
        });
        expect(setApiRes.ok).toBe(true);

        const getApiRes = await client.emitAck<BasicRes>("getApiMcpSettings");
        expect(getApiRes.ok).toBe(true);
        expect(getApiRes.settings?.apiMcpEnabled).toBe(true);
        expect(getApiRes.settings?.apiExternalUrl).toBe("https://arbour.example.test");

        // Arbour self-update settings persist and validate cron schedules
        const getSelfRes = await client.emitAck<BasicRes & { hosts?: Array<{ isLocal: boolean }> }>(
            "getSelfUpdateSettings",
        );
        expect(getSelfRes.ok).toBe(true);
        expect(getSelfRes.settings?.enabled).toBe(false);
        expect(Array.isArray(getSelfRes.hosts)).toBe(true);
        expect(getSelfRes.hosts?.some((h) => h.isLocal)).toBe(true);

        const badCronRes = await client.emitAck<BasicRes>("setSelfUpdateSettings", {
            enabled: true,
            mode: "scheduled",
            schedule: "not-a-cron",
        });
        expect(badCronRes.ok).toBe(false);

        const saveSelfRes = await client.emitAck<BasicRes>("setSelfUpdateSettings", {
            enabled: true,
            mode: "scheduled",
            schedule: "0 4 * * *",
        });
        expect(saveSelfRes.ok).toBe(true);

        const getSelfAfter = await client.emitAck<BasicRes>("getSelfUpdateSettings");
        expect(getSelfAfter.ok).toBe(true);
        expect(getSelfAfter.settings?.enabled).toBe(true);
        expect(getSelfAfter.settings?.mode).toBe("scheduled");
        expect(getSelfAfter.settings?.schedule).toBe("0 4 * * *");

        // Reset back to disabled
        const disableSelfRes = await client.emitAck<BasicRes>("setSelfUpdateSettings", {
            enabled: false,
            mode: "scheduled",
            schedule: "0 4 * * *",
        });
        expect(disableSelfRes.ok).toBe(true);

        // Triggering fleet self-update on a non-containerized server returns clean unsupported outcome
        const triggerRes = await client.emitAck<
            BasicRes & { outcome?: { mainStatus: string; agents: unknown[] } }
        >("triggerFleetSelfUpdate");
        expect(triggerRes.ok).toBe(true);
        expect(triggerRes.outcome?.mainStatus).toBe("unsupported");
    });

    test("concurrent updateService calls on the same stack are serialized with zero overlapping compose up runs", async () => {
        const client1 = await openClient();
        const client2 = await openClient();
        for (const c of [client1, client2]) {
            const loginRes = await c.emitAck<BasicRes>("login", {
                username: "admin",
                password: "IntTestPass123!",
            });
            expect(loginRes.ok).toBe(true);
        }

        const yaml = "services:\n  homeassistant:\n    image: alpine:latest\n";
        const saveRes = await client1.emitAgentAck<BasicRes>(
            "",
            "saveStack",
            "update-race-app",
            yaml,
            "",
            true,
        );
        expect(saveRes.ok).toBe(true);

        // Add artificial delay to compose up so any missing lock causes overlapping docker processes
        server.fakeDocker.setRules([
            { match: "compose pull", exitCode: 0, delayMs: 50 },
            { match: "compose up", exitCode: 0, delayMs: 120 },
        ]);
        server.fakeDocker.clearInvocations();

        const [res1, res2] = await Promise.all([
            client1.emitAgentAck<BasicRes>(
                "",
                "updateService",
                "update-race-app",
                "homeassistant",
                false,
                false,
            ),
            client2.emitAgentAck<BasicRes>(
                "",
                "updateService",
                "update-race-app",
                "homeassistant",
                false,
                false,
            ),
        ]);

        expect(res1.ok).toBe(true);
        expect(res2.ok).toBe(true);

        const upRuns = server.fakeDocker
            .getTimeline()
            .filter((entry) => entry.args[0] === "compose" && entry.args[1] === "up")
            .sort((a, b) => a.startedAt - b.startedAt);
        expect(upRuns).toHaveLength(2);
        // The first `compose up` must finish before the second `compose up` starts
        expect(upRuns[0].finishedAt).toBeLessThanOrEqual(upRuns[1].startedAt);

        // Also verify pull failure propagates cleanly and does not wedge the lock
        server.fakeDocker.setRules([
            { match: "compose pull", exitCode: 1, stderr: "registry timeout\n" },
        ]);
        const failRes = await client1.emitAgentAck<BasicRes>(
            "",
            "updateService",
            "update-race-app",
            "homeassistant",
            false,
            false,
        );
        expect(failRes.ok).toBe(false);
        expect(failRes.msg).toContain("Failed to pull");

        // Subsequent update succeeds (lock was released after failure)
        server.fakeDocker.setRules([]);
        const recoverRes = await client1.emitAgentAck<BasicRes>(
            "",
            "updateService",
            "update-race-app",
            "homeassistant",
            false,
            false,
        );
        expect(recoverRes.ok).toBe(true);

        // Cleanup
        const delRes = await client1.emitAgentAck<BasicRes>("", "deleteStack", "update-race-app");
        expect(delRes.ok).toBe(true);
    });
});
