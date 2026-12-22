import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "./helpers";
import { closeDb, initDb } from "../db/index";
import { SelfUpdateManager } from "../self-update-manager";
import { writeSelfUpdateResult, SELF_UPDATE_RESULT_FILENAME } from "../self-update";
import type { LaunchSelfUpdateResult, SelfContainerInfo } from "../self-update";
import { Settings } from "../settings";
import { getServiceEvents } from "../service-event-logger";
import { ValidationError } from "../util-server";
import type { ArbourServer } from "../arbour-server";
import type { HostInfo } from "../host-connection-pool";
import type { EventTrigger, HostSelfUpdateStatus } from "../../common/types";

const MOCK_SELF: SelfContainerInfo = {
    containerId: "a".repeat(64),
    imageId: "sha256:v1",
    imageRef: "ghcr.io/turtleful/arbour:latest",
    project: "arbour",
    service: "arbour",
    workingDir: "/opt/arbour",
    configFiles: ["/opt/arbour/compose.yaml"],
    dataMount: { type: "bind", source: "/opt/arbour/data" },
};

class TestableSelfUpdateManager extends SelfUpdateManager {
    selfInfoToReturn: SelfContainerInfo | null = MOCK_SELF;
    remoteDigestToReturn = "sha256:remote-v2";
    localDigestsToReturn = ["ghcr.io/turtleful/arbour@sha256:local-v1"];
    launchResult: LaunchSelfUpdateResult = {
        status: "handed_off",
        fromImageId: "sha256:v1",
        toImageId: "sha256:v2",
        helperContainerId: "helper-1",
    };
    launchCalls = 0;
    cronSchedules: string[] = [];
    resumedRollouts: Array<{ trigger: EventTrigger; force: boolean }> = [];

    protected override async detectSelf(): Promise<SelfContainerInfo | null> {
        return this.selfInfoToReturn;
    }

    protected override async getLocalRepoDigests(): Promise<string[]> {
        return this.localDigestsToReturn;
    }

    protected override async performLocalLaunch(): Promise<LaunchSelfUpdateResult> {
        this.launchCalls++;
        return this.launchResult;
    }

    protected override scheduleCron(schedule: string): void {
        this.cronSchedules.push(schedule);
    }

    protected override scheduleAgentRolloutResume(trigger: EventTrigger, force: boolean): void {
        this.resumedRollouts.push({ trigger, force });
    }

    protected override async sleep(): Promise<void> {}
}

function makeMockServer(
    dataDir: string,
    hosts: HostInfo[],
    callHostImpl?: (host: string, event: string, args: unknown[]) => Promise<unknown>,
): ArbourServer {
    return {
        config: { dataDir },
        packageJSON: { version: "0.10.1" },
        hostPool: {
            listHosts: () => hosts,
            callHost: callHostImpl ?? (async () => ({ ok: true })),
        },
    } as unknown as ArbourServer;
}

function makeMockImageRepo(remoteDigest: string, updateAvailable: boolean) {
    return {
        update: async () => ({
            remoteDigest,
            isImageUpdateAvailable: () => updateAvailable,
        }),
    } as never;
}

describe("SelfUpdateManager", () => {
    let tmpDir: string;

    beforeEach(() => {
        const db = initDb(":memory:");
        runMigrations(db.$client);
        Settings.cacheList = {};
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arbour-self-mgr-"));
    });

    afterEach(() => {
        closeDb();
        Settings.cacheList = {};
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("persists toggle & mode settings, normalizes 6-field cron, and rejects invalid cron", async () => {
        const server = makeMockServer(tmpDir, [
            { id: "local", endpoint: "", name: "Main", url: "", isLocal: true, status: "online" },
        ]);
        const mgr = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:local-v1", false),
        });
        await mgr.init();

        const initial = await mgr.getSettings();
        expect(initial.enabled).toBe(false);

        const saved = await mgr.setSettings({
            enabled: true,
            mode: "scheduled",
            schedule: "0 30 3 * * *",
        });
        expect(saved).toEqual({ enabled: true, mode: "scheduled", schedule: "30 3 * * *" });
        expect(mgr.cronSchedules).toEqual(["30 3 * * *"]);

        await expect(
            mgr.setSettings({ enabled: true, mode: "scheduled", schedule: "not a cron" }),
        ).rejects.toBeInstanceOf(ValidationError);

        await mgr.setSettings({ enabled: false, mode: "immediate", schedule: "30 3 * * *" });
        expect((await mgr.getSettings()).enabled).toBe(false);
    });

    test("main instance updates FIRST and defers connected hosts until main restarts healthy", async () => {
        const agentCalls: Array<{ host: string; event: string }> = [];
        const server = makeMockServer(
            tmpDir,
            [
                {
                    id: "local",
                    endpoint: "",
                    name: "Main",
                    url: "",
                    isLocal: true,
                    status: "online",
                },
                {
                    id: "10.0.0.2:5001",
                    endpoint: "10.0.0.2:5001",
                    name: "Agent-1",
                    url: "http://10.0.0.2:5001",
                    isLocal: false,
                    status: "online",
                },
            ],
            async (host, event) => {
                agentCalls.push({ host, event });
                return { ok: true };
            },
        );

        const mgr = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:remote-v2", true),
        });
        await mgr.init();

        const outcome = await mgr.triggerFleetSelfUpdate("scheduled");
        expect(outcome.mainStatus).toBe("handed_off");
        expect(mgr.launchCalls).toBe(1);
        // Agents MUST NOT be touched while main is updating
        expect(agentCalls).toHaveLength(0);

        // Simulate main rebooting healthy after helper writes succeeded result
        writeSelfUpdateResult(path.join(tmpDir, SELF_UPDATE_RESULT_FILENAME), {
            status: "succeeded",
            fromImageId: "sha256:v1",
            toImageId: "sha256:v2",
            toImageDigest: "sha256:remote-v2",
            trigger: "scheduled",
            timestamp: Date.now(),
        });

        const mgrAfterBoot = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:remote-v2", false),
        });
        await mgrAfterBoot.init();

        // Resumes rollout to connected hosts automatically
        expect(mgrAfterBoot.resumedRollouts).toEqual([{ trigger: "scheduled", force: false }]);
        const events = getServiceEvents("arbour", "arbour");
        expect(events[0].success).toBe(true);
    });

    test("main rollback ABORTS connected host rollout and suppresses auto-update loop for that digest", async () => {
        const server = makeMockServer(tmpDir, [
            { id: "local", endpoint: "", name: "Main", url: "", isLocal: true, status: "online" },
            {
                id: "10.0.0.2:5001",
                endpoint: "10.0.0.2:5001",
                name: "Agent-1",
                url: "http://10.0.0.2:5001",
                isLocal: false,
                status: "online",
            },
        ]);

        const mgr1 = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:broken-v2", true),
        });
        await mgr1.init();
        await mgr1.triggerFleetSelfUpdate("immediate");

        // Simulate helper rolling back main due to crash
        writeSelfUpdateResult(path.join(tmpDir, SELF_UPDATE_RESULT_FILENAME), {
            status: "rolled_back",
            fromImageId: "sha256:v1",
            toImageId: "sha256:v2",
            toImageDigest: "sha256:broken-v2",
            trigger: "immediate",
            reason: "Container crash-looped",
            timestamp: Date.now(),
        });

        const mgr2 = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:broken-v2", true),
        });
        await mgr2.init();

        // Agent rollout MUST be aborted
        expect(mgr2.resumedRollouts).toHaveLength(0);
        expect(await mgr2.getFailedDigest()).toBe("sha256:broken-v2");
        expect(getServiceEvents("arbour", "arbour")[0].success).toBe(false);

        // Subsequent automatic check for the same broken digest is skipped (anti-loop)
        const skipped = await mgr2.triggerFleetSelfUpdate("immediate", { force: false });
        expect(skipped.mainStatus).toBe("skipped");
        expect(mgr2.launchCalls).toBe(0);

        // Manual override (force: true) is still allowed
        const forced = await mgr2.triggerFleetSelfUpdate("manual", { force: true });
        expect(forced.mainStatus).toBe("handed_off");
        expect(mgr2.launchCalls).toBe(1);
    });

    test("rolloutToConnectedHosts updates online agents sequentially and skips offline hosts", async () => {
        const order: string[] = [];
        const server = makeMockServer(
            tmpDir,
            [
                {
                    id: "local",
                    endpoint: "",
                    name: "Main",
                    url: "",
                    isLocal: true,
                    status: "online",
                },
                {
                    id: "agent-1:5001",
                    endpoint: "agent-1:5001",
                    name: "Agent-1",
                    url: "http://agent-1:5001",
                    isLocal: false,
                    status: "online",
                },
                {
                    id: "agent-2:5001",
                    endpoint: "agent-2:5001",
                    name: "Agent-2",
                    url: "http://agent-2:5001",
                    isLocal: false,
                    status: "offline",
                },
                {
                    id: "agent-3:5001",
                    endpoint: "agent-3:5001",
                    name: "Agent-3",
                    url: "http://agent-3:5001",
                    isLocal: false,
                    status: "online",
                },
            ],
            async (host, event) => {
                order.push(`${host}:${event}`);
                if (event === "triggerSelfUpdate") {
                    return { ok: true, result: { status: "handed_off" } };
                }
                if (event === "getSelfUpdateStatus") {
                    const status: HostSelfUpdateStatus = {
                        hostId: host,
                        hostName: host,
                        isLocal: false,
                        online: true,
                        supported: true,
                        updateAvailable: false,
                        inProgress: false,
                        lastResult: {
                            status: host === "agent-3:5001" ? "rolled_back" : "succeeded",
                            fromImageId: "sha256:v1",
                            toImageId: "sha256:v2",
                            trigger: "scheduled",
                            reason: host === "agent-3:5001" ? "unhealthy" : undefined,
                            timestamp: Date.now(),
                        },
                    };
                    return { ok: true, status };
                }
                return { ok: true };
            },
        );

        const mgr = new TestableSelfUpdateManager(server, {
            imageRepo: makeMockImageRepo("sha256:local-v1", false),
        });
        await mgr.init();

        const agentResults = await mgr.rolloutToConnectedHosts("scheduled");
        expect(agentResults).toEqual([
            { hostId: "agent-1:5001", hostName: "Agent-1", status: "succeeded", reason: undefined },
            {
                hostId: "agent-2:5001",
                hostName: "Agent-2",
                status: "skipped",
                reason: "Host is offline.",
            },
            {
                hostId: "agent-3:5001",
                hostName: "Agent-3",
                status: "rolled_back",
                reason: "unhealthy",
            },
        ]);
        // Sequential: agent-1 finishes before agent-3 starts
        expect(order).toEqual([
            "agent-1:5001:triggerSelfUpdate",
            "agent-1:5001:getSelfUpdateStatus",
            "agent-3:5001:triggerSelfUpdate",
            "agent-3:5001:getSelfUpdateStatus",
        ]);
    });
});
