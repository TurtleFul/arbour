import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import crypto from "node:crypto";
import { connectSocket, spawnTestServer } from "./helpers/server-harness";
import type { TestServerHandle, TestSocketClient } from "./helpers/server-harness";
import type {
    NotificationSettingsPublic,
    TestNotificationResult,
} from "../../common/notifications";

interface BasicRes {
    ok: boolean;
    msg?: string;
    settings?: NotificationSettingsPublic & { muted?: boolean };
    result?: TestNotificationResult;
}

describe("Notifications Socket.IO & multi-host integration", () => {
    let primary: TestServerHandle;
    let agent: TestServerHandle;
    let receiver: ReturnType<typeof Bun.serve>;
    let receiverUrl: string;
    let received: { path: string; headers: Record<string, string>; body: string }[] = [];
    const clients: TestSocketClient[] = [];

    beforeAll(async () => {
        receiver = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(req) {
                const url = new URL(req.url);
                const body = await req.text();
                const headers: Record<string, string> = {};
                req.headers.forEach((v, k) => {
                    headers[k.toLowerCase()] = v;
                });
                received.push({ path: url.pathname, headers, body });
                return new Response("ok", { status: 200 });
            },
        });
        receiverUrl = `http://127.0.0.1:${receiver.port}`;

        [primary, agent] = await Promise.all([
            spawnTestServer({ prefix: "arbour-notif-primary-" }),
            spawnTestServer({ prefix: "arbour-notif-agent-" }),
        ]);

        const pInit = await connectSocket(primary.baseUrl);
        clients.push(pInit);
        expect((await pInit.emitAck<BasicRes>("setup", "admin", "AdminPass123!")).ok).toBe(true);
        pInit.close();

        const aInit = await connectSocket(agent.baseUrl);
        clients.push(aInit);
        expect((await aInit.emitAck<BasicRes>("setup", "agentadmin", "AgentPass123!")).ok).toBe(
            true,
        );
        aInit.close();
    });

    afterAll(async () => {
        for (const c of clients) {
            c.close();
        }
        receiver?.stop(true);
        await Promise.all([primary?.stop(), agent?.stop()]);
    });

    beforeEach(() => {
        received = [];
    });

    test("unauthenticated sockets are rejected from notification endpoints", async () => {
        const unauth = await connectSocket(primary.baseUrl);
        clients.push(unauth);

        const getRes = await unauth.emitAck<BasicRes>("getNotificationSettings");
        expect(getRes.ok).toBe(false);

        const setRes = await unauth.emitAck<BasicRes>("setNotificationSettings", { enabled: true });
        expect(setRes.ok).toBe(false);

        const testRes = await unauth.emitAck<BasicRes>("testNotification", "ntfy");
        expect(testRes.ok).toBe(false);

        unauth.close();
    });

    test("saves ntfy + webhook settings, masks secrets, broadcasts info, and sends real test deliveries", async () => {
        const client = await connectSocket(primary.baseUrl);
        clients.push(client);
        expect(
            (
                await client.emitAck<BasicRes>("login", {
                    username: "admin",
                    password: "AdminPass123!",
                })
            ).ok,
        ).toBe(true);

        const infoUpdate = client.waitForEvent<{ notificationsEnabled?: boolean }>(
            "info",
            (info) => info.notificationsEnabled === true,
            5_000,
        );

        const saveRes = await client.emitAck<BasicRes>("setNotificationSettings", {
            enabled: true,
            cooldownMinutes: 3,
            events: {
                containerCrash: true,
                stackUpDown: true,
            },
            ntfy: {
                enabled: true,
                serverUrl: receiverUrl,
                topic: "arbour-int-topic",
                authType: "token",
                token: "tk_int_secret",
                priority: "auto",
            },
            webhook: {
                enabled: true,
                url: `${receiverUrl}/webhook-int`,
                authHeader: "Bearer wh_int_secret",
                signingSecret: "int_hmac_secret",
                customHeaders: [{ name: "X-Test-Header", value: "yes" }],
            },
        });

        expect(saveRes.ok).toBe(true);
        expect(saveRes.settings?.enabled).toBe(true);
        expect(saveRes.settings?.ntfy.hasToken).toBe(true);
        expect(saveRes.settings?.webhook.hasAuthHeader).toBe(true);
        expect(saveRes.settings?.webhook.hasSigningSecret).toBe(true);

        const updatedInfo = await infoUpdate;
        expect(updatedInfo.notificationsEnabled).toBe(true);

        // Send test ntfy
        const ntfyTest = await client.emitAck<BasicRes>("testNotification", "ntfy");
        expect(ntfyTest.ok).toBe(true);
        expect(received).toHaveLength(1);
        expect(received[0].path).toBe("/arbour-int-topic");
        expect(received[0].headers["authorization"]).toBe("Bearer tk_int_secret");

        // Send test webhook
        const whTest = await client.emitAck<BasicRes>("testNotification", "webhook");
        expect(whTest.ok).toBe(true);
        expect(received).toHaveLength(2);
        const whReq = received[1];
        expect(whReq.path).toBe("/webhook-int");
        expect(whReq.headers["authorization"]).toBe("Bearer wh_int_secret");
        expect(whReq.headers["x-test-header"]).toBe("yes");
        const expectedSig =
            "sha256=" +
            crypto
                .createHmac("sha256", "int_hmac_secret")
                .update(whReq.body, "utf-8")
                .digest("hex");
        expect(whReq.headers["x-arbour-signature-256"]).toBe(expectedSig);

        // Local per-stack mute roundtrip
        const muteSet = await client.emitAgentAck<BasicRes>(
            "",
            "setStackNotificationSettings",
            "demo-stack",
            { muted: true },
        );
        expect(muteSet.ok).toBe(true);
        expect(muteSet.settings?.muted).toBe(true);

        const muteGet = await client.emitAgentAck<BasicRes>(
            "",
            "getStackNotificationSettings",
            "demo-stack",
        );
        expect(muteGet.ok).toBe(true);
        expect(muteGet.settings?.muted).toBe(true);

        // Multi-host: register remote agent and proxy per-stack mute to remote agent
        const onlinePromise = client.waitForEvent<{ endpoint: string; status: string }>(
            "agentStatus",
            (p) => p.endpoint === agent.host && p.status === "online",
            10_000,
        );
        const addRes = await client.emitAck<BasicRes>("addAgent", {
            url: agent.baseUrl,
            username: "agentadmin",
            password: "AgentPass123!",
            name: "Remote Node",
        });
        expect(addRes.ok).toBe(true);
        await onlinePromise;

        const remoteMuteSet = await client.emitAgentAck<BasicRes>(
            agent.host,
            "setStackNotificationSettings",
            "remote-stack",
            { muted: true },
        );
        expect(remoteMuteSet.ok).toBe(true);
        expect(remoteMuteSet.settings?.muted).toBe(true);

        const remoteMuteGet = await client.emitAgentAck<BasicRes>(
            agent.host,
            "getStackNotificationSettings",
            "remote-stack",
        );
        expect(remoteMuteGet.ok).toBe(true);
        expect(remoteMuteGet.settings?.muted).toBe(true);

        // Clean up
        await client.emitAck<BasicRes>("removeAgent", agent.baseUrl);
        client.close();
    });
});
