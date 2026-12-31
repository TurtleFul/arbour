import { describe, expect, test, beforeAll, afterAll, beforeEach } from "bun:test";
import crypto from "node:crypto";
import { initDb, closeDb } from "../db/index";
import { runMigrations } from "./helpers";
import { Settings } from "../settings";
import {
    createDefaultNotificationSettings,
    type NotificationPayload,
} from "../../common/notifications";
import {
    NtfyProvider,
    resolveNtfyPriority,
    validateNtfyTopic,
} from "../notifications/ntfy-provider";
import { WebhookProvider, computeWebhookSignature } from "../notifications/webhook-provider";
import { DockerEventMonitor, type DockerMonitorEvent } from "../notifications/docker-event-monitor";
import { NotificationManager } from "../notifications/notification-manager";
import type { ArbourServer } from "../arbour-server";

interface CapturedRequest {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: string;
}

describe("Notification providers (real HTTP capture)", () => {
    let captureServer: ReturnType<typeof Bun.serve>;
    let captureUrl: string;
    let requests: CapturedRequest[] = [];
    let nextStatus = 200;

    beforeAll(() => {
        captureServer = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(req) {
                const url = new URL(req.url);
                const body = await req.text();
                const headers: Record<string, string> = {};
                req.headers.forEach((v, k) => {
                    headers[k.toLowerCase()] = v;
                });
                requests.push({
                    method: req.method,
                    path: url.pathname,
                    headers,
                    body,
                });
                return new Response(nextStatus >= 400 ? "simulated error" : "ok", {
                    status: nextStatus,
                });
            },
        });
        captureUrl = `http://127.0.0.1:${captureServer.port}`;
    });

    afterAll(() => {
        captureServer.stop(true);
    });

    beforeEach(() => {
        requests = [];
        nextStatus = 200;
    });

    test("NtfyProvider delivers POST with priority, tags, Bearer token, Click URL, and sanitizes headers", async () => {
        const provider = new NtfyProvider();
        const settings = createDefaultNotificationSettings();
        settings.ntfy = {
            enabled: true,
            serverUrl: captureUrl,
            topic: "homelab-alerts",
            authType: "token",
            token: "tk_secret123",
            username: "",
            password: "",
            priority: "auto",
            clickBaseUrl: "https://arbour.local",
        };

        const payload: NotificationPayload = {
            event: "containerCrash",
            severity: "error",
            title: "[Local] Container Crashed — web 🔥",
            message: "Container myapp-web-1 exited with code 137.",
            host: "Local",
            stack: "myapp",
            service: "web",
            container: "myapp-web-1",
            timestamp: "2026-12-31T20:00:00.000Z",
        };

        const res = await provider.send(payload, settings);
        expect(res.ok).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(requests).toHaveLength(1);

        const req = requests[0];
        expect(req.method).toBe("POST");
        expect(req.path).toBe("/homelab-alerts");
        expect(req.headers["authorization"]).toBe("Bearer tk_secret123");
        expect(req.headers["priority"]).toBe("urgent");
        expect(req.headers["tags"]).toBe("rotating_light,skull");
        expect(req.headers["click"]).toBe("https://arbour.local/compose/myapp");
        // Non-Latin1 chars sanitized cleanly so fetch never fails
        expect(req.headers["title"]).toBe("[Local] Container Crashed - web");
        expect(req.body).toBe("Container myapp-web-1 exited with code 137.");
    });

    test("NtfyProvider supports Basic auth, fixed priority override, and remote host Click URL", async () => {
        const provider = new NtfyProvider();
        const settings = createDefaultNotificationSettings();
        settings.ntfy = {
            enabled: true,
            serverUrl: captureUrl,
            topic: "ops",
            authType: "basic",
            token: "",
            username: "admin",
            password: "s3cret!",
            priority: "low",
            clickBaseUrl: "https://arbour.local/",
        };

        const payload: NotificationPayload = {
            event: "containerCrash",
            severity: "error",
            title: "Crash",
            message: "boom",
            host: "Node B",
            hostEndpoint: "10.0.0.2:5001",
            stack: "media",
            timestamp: "2026-12-31T20:00:00.000Z",
        };

        const res = await provider.send(payload, settings);
        expect(res.ok).toBe(true);
        expect(requests[0].headers["authorization"]).toBe(
            `Basic ${Buffer.from("admin:s3cret!").toString("base64")}`,
        );
        expect(requests[0].headers["priority"]).toBe("low");
        expect(requests[0].headers["click"]).toBe(
            "https://arbour.local/compose/media/10.0.0.2%3A5001",
        );
    });

    test("NtfyProvider validates topic and surfaces HTTP errors", async () => {
        expect(() => validateNtfyTopic("")).toThrow();
        expect(() => validateNtfyTopic("bad/topic")).toThrow();
        expect(() => validateNtfyTopic("bad topic")).toThrow();
        expect(validateNtfyTopic("good-topic_1")).toBe("good-topic_1");

        const provider = new NtfyProvider();
        const settings = createDefaultNotificationSettings();
        settings.ntfy = {
            ...settings.ntfy,
            enabled: true,
            serverUrl: captureUrl,
            topic: "alerts",
        };
        nextStatus = 401;

        const res = await provider.send(
            {
                event: "test",
                severity: "info",
                title: "Test",
                message: "hello",
                host: "Local",
                timestamp: "2026-12-31T20:00:00.000Z",
            },
            settings,
        );
        expect(res.ok).toBe(false);
        expect(res.statusCode).toBe(401);
        expect(res.message).toContain("401");

        // Missing token with authType=token fails fast with a clear ValidationError
        const missingTokenSettings = createDefaultNotificationSettings();
        missingTokenSettings.ntfy = {
            ...missingTokenSettings.ntfy,
            enabled: true,
            serverUrl: captureUrl,
            topic: "alerts",
            authType: "token",
            token: "",
        };
        await expect(
            provider.send(
                {
                    event: "test",
                    severity: "info",
                    title: "Test",
                    message: "hello",
                    host: "Local",
                    timestamp: "2026-12-31T20:00:00.000Z",
                },
                missingTokenSettings,
            ),
        ).rejects.toThrow("ntfy access token is required");

        // Accidental leading "Bearer " prefix is normalized cleanly
        nextStatus = 200;
        requests = [];
        missingTokenSettings.ntfy.token = "Bearer tk_prefixed";
        const strippedRes = await provider.send(
            {
                event: "test",
                severity: "info",
                title: "Test",
                message: "hello",
                host: "Local",
                timestamp: "2026-12-31T20:00:00.000Z",
            },
            missingTokenSettings,
        );
        expect(strippedRes.ok).toBe(true);
        expect(requests[0].headers["authorization"]).toBe("Bearer tk_prefixed");
    });

    test("resolveNtfyPriority maps severities accurately", () => {
        const base: NotificationPayload = {
            event: "test",
            severity: "info",
            title: "t",
            message: "m",
            host: "Local",
            timestamp: "",
        };
        expect(resolveNtfyPriority("auto", { ...base, event: "containerCrash" })).toBe("urgent");
        expect(resolveNtfyPriority("auto", { ...base, event: "updateFailed" })).toBe("urgent");
        expect(resolveNtfyPriority("auto", { ...base, event: "containerUnhealthy" })).toBe("high");
        expect(
            resolveNtfyPriority("auto", { ...base, event: "hostStatus", severity: "error" }),
        ).toBe("high");
        expect(
            resolveNtfyPriority("auto", { ...base, event: "hostStatus", severity: "success" }),
        ).toBe("default");
        expect(resolveNtfyPriority("auto", { ...base, event: "imageUpdateAvailable" })).toBe("low");
        expect(resolveNtfyPriority("high", { ...base, event: "imageUpdateAvailable" })).toBe(
            "high",
        );
    });

    test("WebhookProvider sends JSON body, custom headers, Authorization, and valid HMAC-SHA256 signature", async () => {
        const provider = new WebhookProvider();
        const settings = createDefaultNotificationSettings();
        settings.webhook = {
            enabled: true,
            url: `${captureUrl}/hook`,
            authHeader: "Bearer hook-token",
            signingSecret: "top-secret-key",
            customHeaders: [{ name: "X-Custom-Source", value: "homelab" }],
        };

        const payload: NotificationPayload = {
            event: "updateFailed",
            severity: "error",
            title: "[Local] Update Failed: myapp/web",
            message: "Pull failed",
            host: "Local",
            stack: "myapp",
            service: "web",
            trigger: "scheduled",
            details: { error: "timeout" },
            timestamp: "2026-12-31T20:00:00.000Z",
            stackMuted: false,
        };

        const res = await provider.send(payload, settings, { appVersion: "0.11.2" });
        expect(res.ok).toBe(true);
        expect(requests).toHaveLength(1);

        const req = requests[0];
        expect(req.path).toBe("/hook");
        expect(req.headers["content-type"]).toBe("application/json");
        expect(req.headers["user-agent"]).toBe("Arbour/0.11.2");
        expect(req.headers["x-arbour-event"]).toBe("updateFailed");
        expect(req.headers["authorization"]).toBe("Bearer hook-token");
        expect(req.headers["x-custom-source"]).toBe("homelab");

        const expectedSig =
            "sha256=" +
            crypto.createHmac("sha256", "top-secret-key").update(req.body, "utf-8").digest("hex");
        expect(req.headers["x-arbour-signature-256"]).toBe(expectedSig);
        expect(computeWebhookSignature("top-secret-key", req.body)).toBe(expectedSig);

        const parsed = JSON.parse(req.body);
        expect(parsed.event).toBe("updateFailed");
        expect(parsed.stack).toBe("myapp");
        expect(parsed.service).toBe("web");
        expect(parsed.details).toEqual({ error: "timeout" });
        // Internal fields stripped
        expect(parsed.stackMuted).toBeUndefined();
    });
});

describe("DockerEventMonitor", () => {
    test("emits crash, OOM (deduped with die), unhealthy/recovered, up/down, and ignores standalone containers", () => {
        let nowMs = 1_000_000;
        const emitted: DockerMonitorEvent[] = [];
        const monitor = new DockerEventMonitor((ev) => emitted.push(ev), {
            now: () => nowMs,
            intentionalGraceMs: 5_000,
        });

        // Standalone container (no com.docker.compose.project) -> ignored
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: { ID: "standalone1", Attributes: { name: "oneoff", exitCode: "1" } },
            }),
        );
        expect(emitted).toHaveLength(0);

        // Non-zero exit -> containerCrash
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: {
                    ID: "c1",
                    Attributes: {
                        name: "app-web-1",
                        exitCode: "137",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "web",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(1);
        expect(emitted[0].event).toBe("containerCrash");
        expect(emitted[0].stack).toBe("app");
        expect(emitted[0].service).toBe("web");

        // OOM followed immediately by die -> only 1 OOM crash event
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "oom",
                Actor: {
                    ID: "c2",
                    Attributes: {
                        name: "app-worker-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "worker",
                    },
                },
            }),
        );
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: {
                    ID: "c2",
                    Attributes: {
                        name: "app-worker-1",
                        exitCode: "137",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "worker",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(2);
        expect(emitted[1].event).toBe("containerCrash");
        expect(emitted[1].details?.oom).toBe(true);

        // Healthy without prior unhealthy -> ignored
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "health_status: healthy",
                Actor: {
                    ID: "c3",
                    Attributes: {
                        name: "app-db-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "db",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(2);

        // Unhealthy -> containerUnhealthy, then healthy -> containerRecovered
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "health_status: unhealthy",
                Actor: {
                    ID: "c3",
                    Attributes: {
                        name: "app-db-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "db",
                    },
                },
            }),
        );
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "health_status: healthy",
                Actor: {
                    ID: "c3",
                    Attributes: {
                        name: "app-db-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "db",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(4);
        expect(emitted[2].event).toBe("containerUnhealthy");
        expect(emitted[3].event).toBe("containerRecovered");

        // Graceful exit (exitCode 0) -> stackUpDown, start -> stackUpDown
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: {
                    ID: "c4",
                    Attributes: {
                        name: "app-cache-1",
                        exitCode: "0",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "cache",
                    },
                },
            }),
        );
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "start",
                Actor: {
                    ID: "c4",
                    Attributes: {
                        name: "app-cache-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "cache",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(6);
        expect(emitted[4].event).toBe("stackUpDown");
        expect(emitted[5].event).toBe("stackUpDown");

        // Intentional operation suppresses events during op AND during grace window
        const release = monitor.beginIntentionalOp("app", "");
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: {
                    ID: "c1",
                    Attributes: {
                        name: "app-web-1",
                        exitCode: "143",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "web",
                    },
                },
            }),
        );
        release();
        nowMs += 2_000; // still inside 5s grace window
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "start",
                Actor: {
                    ID: "c1",
                    Attributes: {
                        name: "app-web-1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "web",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(6);

        // After grace window expires, crashes emit normally again
        nowMs += 5_000;
        monitor.handleRawLine(
            JSON.stringify({
                Type: "container",
                Action: "die",
                Actor: {
                    ID: "c1",
                    Attributes: {
                        name: "app-web-1",
                        exitCode: "1",
                        "com.docker.compose.project": "app",
                        "com.docker.compose.service": "web",
                    },
                },
            }),
        );
        expect(emitted).toHaveLength(7);
        expect(emitted[6].event).toBe("containerCrash");
    });
});

describe("NotificationManager (DB persistence, cooldown, mute, dedupe, host grace)", () => {
    let captureServer: ReturnType<typeof Bun.serve>;
    let captureUrl: string;
    let received: { path: string; body: string; headers: Record<string, string> }[] = [];
    let nowMs = 10_000_000;
    let manager: NotificationManager;

    beforeAll(() => {
        const db = initDb(":memory:");
        runMigrations(db.$client);

        captureServer = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(req) {
                const url = new URL(req.url);
                const body = await req.text();
                const headers: Record<string, string> = {};
                req.headers.forEach((v, k) => {
                    headers[k.toLowerCase()] = v;
                });
                received.push({ path: url.pathname, body, headers });
                return new Response("ok", { status: 200 });
            },
        });
        captureUrl = `http://127.0.0.1:${captureServer.port}`;
    });

    afterAll(() => {
        manager?.stop();
        captureServer.stop(true);
        Settings.stopCacheCleaner();
        Settings.cacheList = {};
        closeDb();
    });

    beforeEach(() => {
        received = [];
        nowMs = 10_000_000;
        Settings.cacheList = {};
        manager?.stop();

        const mockServer = {
            packageJSON: { version: "0.11.2" },
            hostPool: {
                listHosts: () => [
                    {
                        id: "local",
                        endpoint: "",
                        name: "MainLab",
                        url: "",
                        isLocal: true,
                        status: "online",
                    },
                ],
                startNotificationMonitoring: () => {},
                stopNotificationMonitoring: () => {},
            },
        } as unknown as ArbourServer;

        manager = new NotificationManager(mockServer, {
            now: () => nowMs,
            hostOfflineGraceMs: 50,
            dockerMonitorOptions: {
                // Prevent spawning real docker during unit test
                spawnProcess: () => ({
                    stdout: null,
                    exited: new Promise<number>(() => {}),
                    kill: () => {},
                }),
            },
        });
    });

    test("persists settings, masks secrets on read, preserves secrets on omit, clears on empty string", async () => {
        const saved = await manager.setSettings({
            enabled: true,
            cooldownMinutes: 5,
            ntfy: {
                enabled: true,
                serverUrl: captureUrl,
                topic: "alerts",
                authType: "token",
                token: "tk_original",
            },
            webhook: {
                enabled: true,
                url: `${captureUrl}/hook`,
                authHeader: "Bearer wh_secret",
                signingSecret: "hmac_secret",
                customHeaders: [{ name: "X-Env", value: "prod" }],
            },
        });

        expect(saved.enabled).toBe(true);
        expect(saved.ntfy.hasToken).toBe(true);
        expect("token" in saved.ntfy).toBe(false);
        expect(saved.webhook.hasAuthHeader).toBe(true);
        expect(saved.webhook.hasSigningSecret).toBe(true);
        expect("signingSecret" in saved.webhook).toBe(false);

        // Partial update omitting secrets preserves them
        await manager.setSettings({ cooldownMinutes: 10 });
        const raw = await manager.getSettings();
        expect(raw.cooldownMinutes).toBe(10);
        expect(raw.ntfy.token).toBe("tk_original");
        expect(raw.webhook.signingSecret).toBe("hmac_secret");

        // Explicit empty string clears secret
        const cleared = await manager.setSettings({
            ntfy: { token: "" },
            webhook: { signingSecret: "" },
        });
        expect(cleared.ntfy.hasToken).toBe(false);
        expect(cleared.webhook.hasSigningSecret).toBe(false);
    });

    test("enforces event toggles, per-stack mute, cooldown throttling, and manual trigger skip", async () => {
        await manager.setSettings({
            enabled: true,
            cooldownMinutes: 5,
            events: {
                containerCrash: true,
                containerUnhealthy: true,
                containerRecovered: true,
                stackUpDown: true,
                updateSucceeded: true,
                updateFailed: true,
                imageUpdateAvailable: true,
                selfUpdate: true,
                hostStatus: true,
            },
            ntfy: {
                enabled: true,
                serverUrl: captureUrl,
                topic: "alerts",
                authType: "none",
            },
            webhook: {
                enabled: true,
                url: `${captureUrl}/hook`,
            },
        });

        // 1. Crash delivers to BOTH ntfy and webhook
        await manager.notifyLocalEvent({
            event: "containerCrash",
            severity: "error",
            title: "Crash: web",
            message: "Exited 1",
            stack: "myapp",
            service: "web",
        });
        expect(received).toHaveLength(2);
        expect(received.map((r) => r.path).sort()).toEqual(["/alerts", "/hook"]);

        // 2. Immediate repeat crash is throttled by 5m cooldown
        nowMs += 60_000;
        await manager.notifyLocalEvent({
            event: "containerCrash",
            severity: "error",
            title: "Crash: web",
            message: "Exited 1 again",
            stack: "myapp",
            service: "web",
        });
        expect(received).toHaveLength(2);

        // 3. After cooldown expires, crash sends again
        nowMs += 5 * 60_000;
        await manager.notifyLocalEvent({
            event: "containerCrash",
            severity: "error",
            title: "Crash: web",
            message: "Exited 1 after cooldown",
            stack: "myapp",
            service: "web",
        });
        expect(received).toHaveLength(4);

        // 4. Per-stack mute suppresses alerts for that stack
        manager.setStackMuted("myapp", true);
        expect(manager.isStackMuted("myapp")).toBe(true);
        nowMs += 10 * 60_000;
        await manager.notifyLocalEvent({
            event: "containerCrash",
            severity: "error",
            title: "Crash: web",
            message: "Should be muted",
            stack: "myapp",
            service: "web",
        });
        expect(received).toHaveLength(4);

        manager.deleteStackMute("myapp");
        expect(manager.isStackMuted("myapp")).toBe(false);

        // 5. Manual update / lifecycle skipped, automated delivered
        await manager.notifyUpdateOutcome({
            stackName: "myapp",
            serviceName: "web",
            trigger: "manual",
            success: true,
        });
        await manager.notifyStackLifecycle({
            stackName: "myapp",
            action: "stop",
            trigger: "manual",
        });
        expect(received).toHaveLength(4);

        await manager.notifyUpdateOutcome({
            stackName: "myapp",
            serviceName: "web",
            trigger: "scheduled",
            success: true,
        });
        expect(received).toHaveLength(6);

        // 6. Image update available deduped per remote digest
        await manager.notifyImageUpdateAvailable("myapp", "web", "nginx:latest", "sha256:aaa");
        await manager.notifyImageUpdateAvailable("myapp", "web", "nginx:latest", "sha256:aaa");
        expect(received).toHaveLength(8);
        await manager.notifyImageUpdateAvailable("myapp", "web", "nginx:latest", "sha256:bbb");
        expect(received).toHaveLength(10);
    });

    test("host offline grace period ignores brief blips and alerts sustained outage + reconnect", async () => {
        await manager.setSettings({
            enabled: true,
            events: { hostStatus: true },
            ntfy: { enabled: false, serverUrl: captureUrl, topic: "a" },
            webhook: { enabled: true, url: `${captureUrl}/hook` },
        });

        // Host comes online, then briefly disconnects & reconnects within 50ms grace -> no alert
        manager.onHostStatusChange("10.0.0.2:5001", "Node B", "online");
        manager.onHostStatusChange("10.0.0.2:5001", "Node B", "offline");
        await Bun.sleep(15);
        manager.onHostStatusChange("10.0.0.2:5001", "Node B", "online");
        await Bun.sleep(80);
        expect(received).toHaveLength(0);

        // Sustained offline past 50ms grace -> offline alert, then online -> recovery alert
        manager.onHostStatusChange("10.0.0.2:5001", "Node B", "offline");
        await Bun.sleep(100);
        expect(received).toHaveLength(1);
        expect(JSON.parse(received[0].body).details.status).toBe("offline");

        manager.onHostStatusChange("10.0.0.2:5001", "Node B", "online");
        await Bun.sleep(50);
        expect(received).toHaveLength(2);
        expect(JSON.parse(received[1].body).details.status).toBe("online");
    });

    test("handleRemoteEvent tags host name and respects remote stackMuted flag", async () => {
        await manager.setSettings({
            enabled: true,
            events: { containerCrash: true },
            ntfy: { enabled: false, serverUrl: captureUrl, topic: "a" },
            webhook: { enabled: true, url: `${captureUrl}/hook` },
        });

        await manager.handleRemoteEvent("Worker Node B", "10.0.0.2:5001", {
            event: "containerCrash",
            severity: "error",
            title: "Container Crashed: remote-app/api",
            message: "Exited 1",
            host: "Local",
            stack: "remote-app",
            service: "api",
            timestamp: "2026-12-31T20:00:00.000Z",
            stackMuted: true,
        });
        expect(received).toHaveLength(0);

        await manager.handleRemoteEvent("Worker Node B", "10.0.0.2:5001", {
            event: "containerCrash",
            severity: "error",
            title: "Container Crashed: remote-app/api",
            message: "Exited 1",
            host: "Local",
            stack: "remote-app",
            service: "api",
            timestamp: "2026-12-31T20:00:00.000Z",
            stackMuted: false,
        });
        expect(received).toHaveLength(1);
        const body = JSON.parse(received[0].body);
        expect(body.host).toBe("Worker Node B");
        expect(body.title).toContain("[Worker Node B]");
    });
});
