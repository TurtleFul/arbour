import { log } from "./log";
import { Settings } from "./settings";
import { Stack } from "./stack";
import { ImageRepository } from "./image-repository";
import { normalizeCronSchedule } from "./stack-auto-update-manager";
import { logServiceEvent } from "./service-event-logger";
import { ValidationError } from "./util-server";
import {
    consumeSelfUpdateResult,
    detectSelfContainer,
    launchSelfUpdate,
    validateSelfUpdateSupport,
    defaultDockerCli,
    SELF_UPDATE_PULL_TIMEOUT_MS,
} from "./self-update";
import type { DockerCli, LaunchSelfUpdateResult, SelfContainerInfo } from "./self-update";
import type { ArbourServer } from "./arbour-server";
import type {
    EventTrigger,
    HostSelfUpdateStatus,
    SelfUpdateMode,
    SelfUpdateResultRecord,
    SelfUpdateSettings,
} from "../common/types";

const SETTING_ENABLED = "selfUpdateEnabled";
const SETTING_MODE = "selfUpdateMode";
const SETTING_SCHEDULE = "selfUpdateSchedule";
const SETTING_FAILED_DIGEST = "selfUpdateFailedDigest";
const SETTING_LAST_RESULT = "selfUpdateLastResult";
const SETTING_PENDING_ROLLOUT = "selfUpdatePendingRollout";

const DEFAULT_SCHEDULE = "0 4 * * *";
const PENDING_ROLLOUT_MAX_AGE_MS = 30 * 60 * 1000;
const AGENT_RECONNECT_GRACE_MS = 15_000;
const AGENT_UPDATE_WAIT_TIMEOUT_MS = 115_000;
const AGENT_POLL_INTERVAL_MS = 3_000;

type PendingRolloutState = {
    targetDigest?: string;
    trigger: EventTrigger;
    force?: boolean;
    requestedAt: number;
};

export interface FleetSelfUpdateOutcome {
    mainStatus: "handed_off" | "up_to_date" | "skipped" | "unsupported";
    agents: Array<{
        hostId: string;
        hostName: string;
        status: "succeeded" | "rolled_back" | "failed" | "up_to_date" | "skipped" | "unsupported";
        reason?: string;
    }>;
}

export class SelfUpdateManager {
    private server: ArbourServer;
    private docker: DockerCli;
    private imageRepo: ImageRepository;
    private cronJob: Bun.CronJob | null = null;
    private resumeTimer: ReturnType<typeof setTimeout> | null = null;
    private selfInfo: SelfContainerInfo | null = null;
    private remoteImageDigest: string = "";
    private updateAvailable: boolean = false;
    private inProgress: boolean = false;

    constructor(server: ArbourServer, deps?: { docker?: DockerCli; imageRepo?: ImageRepository }) {
        this.server = server;
        this.docker = deps?.docker ?? defaultDockerCli;
        this.imageRepo = deps?.imageRepo ?? new ImageRepository();
    }

    /**
     * Detect self container, hide Arbour from stack list, reconcile any
     * completed/rolled-back self-update result, and start scheduled cron.
     */
    async init(): Promise<void> {
        this.selfInfo = await this.detectSelf();
        Stack.setSelfProjectName(this.selfInfo?.project ?? null);
        if (this.selfInfo?.project) {
            log.info(
                "selfUpdate",
                `Detected self compose project '${this.selfInfo.project}' (service '${this.selfInfo.service}') — hidden from stack list`,
            );
        }

        await this.reconcileStartupResult();

        const settings = await this.getSettings();
        if (settings.enabled && settings.mode === "scheduled" && settings.schedule) {
            this.scheduleCron(settings.schedule);
        }
    }

    stop(): void {
        this.unscheduleCron();
        if (this.resumeTimer) {
            clearTimeout(this.resumeTimer);
            this.resumeTimer = null;
        }
    }

    protected async detectSelf(): Promise<SelfContainerInfo | null> {
        return await detectSelfContainer(this.docker);
    }

    getSelfInfo(): SelfContainerInfo | null {
        return this.selfInfo;
    }

    async getSettings(): Promise<SelfUpdateSettings> {
        const enabled = Boolean(await Settings.get(SETTING_ENABLED));
        const rawMode = (await Settings.get(SETTING_MODE)) as string | null;
        const mode: SelfUpdateMode = rawMode === "immediate" ? "immediate" : "scheduled";
        const schedule =
            ((await Settings.get(SETTING_SCHEDULE)) as string | null) ?? DEFAULT_SCHEDULE;
        return { enabled, mode, schedule };
    }

    async setSettings(settings: SelfUpdateSettings): Promise<SelfUpdateSettings> {
        if (typeof settings.enabled !== "boolean") {
            throw new ValidationError("enabled must be a boolean");
        }
        if (settings.mode !== "immediate" && settings.mode !== "scheduled") {
            throw new ValidationError(`Invalid self-update mode: ${String(settings.mode)}`);
        }

        let scheduleToSave = settings.schedule?.trim() || DEFAULT_SCHEDULE;
        if (settings.enabled && settings.mode === "scheduled") {
            if (!settings.schedule || !settings.schedule.trim()) {
                throw new ValidationError("Cron schedule is required for scheduled mode");
            }
            scheduleToSave = normalizeCronSchedule(settings.schedule);
            try {
                Bun.cron.parse(scheduleToSave);
            } catch (e) {
                throw new ValidationError(
                    `Invalid cron schedule: ${e instanceof Error ? e.message : String(e)}`,
                );
            }
        } else if (settings.schedule && settings.schedule.trim()) {
            scheduleToSave = normalizeCronSchedule(settings.schedule);
        }

        await Settings.set(SETTING_ENABLED, settings.enabled, "self-update");
        await Settings.set(SETTING_MODE, settings.mode, "self-update");
        await Settings.set(SETTING_SCHEDULE, scheduleToSave, "self-update");

        this.unscheduleCron();
        if (settings.enabled && settings.mode === "scheduled") {
            this.scheduleCron(scheduleToSave);
        }

        const saved: SelfUpdateSettings = {
            enabled: settings.enabled,
            mode: settings.mode,
            schedule: scheduleToSave,
        };

        if (saved.enabled && saved.mode === "immediate") {
            this.checkAndAutoUpdate("immediate").catch((e) => {
                log.error("selfUpdate", `Immediate self-update check failed: ${e}`);
            });
        }

        return saved;
    }

    async getFailedDigest(): Promise<string | null> {
        const val = (await Settings.get(SETTING_FAILED_DIGEST)) as string | null;
        return val || null;
    }

    async getLastResult(): Promise<SelfUpdateResultRecord | null> {
        const val = (await Settings.get(SETTING_LAST_RESULT)) as SelfUpdateResultRecord | null;
        return val && typeof val === "object" ? val : null;
    }

    /**
     * Reconcile any `self-update-result.json` written by the detached helper
     * container before Arbour restarted.
     *
     * - If main succeeded and a pending multi-host rollout exists, resume
     *   rolling out to connected hosts after a short reconnect grace period.
     * - If main rolled back or failed, ABORT any pending agent rollout and
     *   record `failedSelfUpdateDigest` to prevent an auto-update boot loop.
     */
    async reconcileStartupResult(): Promise<SelfUpdateResultRecord | null> {
        const dataDir = this.server.config?.dataDir;
        if (!dataDir) {
            return null;
        }
        const result = consumeSelfUpdateResult(dataDir);
        if (!result) {
            return null;
        }

        await Settings.set(SETTING_LAST_RESULT, result, "self-update");
        logServiceEvent(
            this.selfInfo?.project || "arbour",
            this.selfInfo?.service || "arbour",
            "update",
            result.trigger,
            result.status === "succeeded",
        );

        this.server.notificationManager
            ?.notifySelfUpdate({
                state: result.status,
                trigger: result.trigger,
                reason: result.reason,
            })
            .catch(() => {});

        const pending = (await Settings.get(SETTING_PENDING_ROLLOUT)) as PendingRolloutState | null;
        await Settings.set(SETTING_PENDING_ROLLOUT, "", "self-update");

        if (result.status === "succeeded") {
            await Settings.set(SETTING_FAILED_DIGEST, "", "self-update");
            log.info("selfUpdate", `Arbour self-update succeeded (${result.toImageId})`);

            if (
                pending &&
                typeof pending === "object" &&
                Date.now() - pending.requestedAt < PENDING_ROLLOUT_MAX_AGE_MS
            ) {
                log.info(
                    "selfUpdate",
                    "Main instance updated successfully — resuming rollout to connected hosts",
                );
                this.scheduleAgentRolloutResume(pending.trigger, Boolean(pending.force));
            }
        } else {
            const failedId = result.toImageDigest || result.toImageId;
            if (failedId) {
                await Settings.set(SETTING_FAILED_DIGEST, failedId, "self-update");
            }
            if (pending && typeof pending === "object") {
                log.warn(
                    "selfUpdate",
                    `Main instance self-update ${result.status} (${result.reason ?? "unknown"}) — aborting rollout to connected hosts`,
                );
            } else {
                log.warn(
                    "selfUpdate",
                    `Arbour self-update ${result.status}: ${result.reason ?? "unknown"}`,
                );
            }
        }

        return result;
    }

    protected scheduleAgentRolloutResume(trigger: EventTrigger, force: boolean): void {
        if (this.resumeTimer) {
            clearTimeout(this.resumeTimer);
        }
        this.resumeTimer = setTimeout(() => {
            this.resumeTimer = null;
            this.rolloutToConnectedHosts(trigger, { force }).catch((e) => {
                log.error("selfUpdate", `Resumed agent rollout failed: ${e}`);
            });
        }, AGENT_RECONNECT_GRACE_MS);
        this.resumeTimer.unref?.();
    }

    protected scheduleCron(schedule: string): void {
        try {
            this.cronJob = Bun.cron(schedule, async () => {
                await this.checkAndAutoUpdate("scheduled");
            });
            log.info("selfUpdate", `Scheduled Arbour self-update cron: ${schedule}`);
        } catch (e) {
            log.error("selfUpdate", `Failed to schedule self-update cron '${schedule}': ${e}`);
        }
    }

    private unscheduleCron(): void {
        if (this.cronJob) {
            this.cronJob.stop();
            this.cronJob = null;
        }
    }

    /**
     * Check whether a newer remote image digest exists for this Arbour container.
     */
    async checkSelfImageUpdate(): Promise<boolean> {
        if (!this.selfInfo?.imageRef || !this.selfInfo.imageId) {
            this.updateAvailable = false;
            return false;
        }
        try {
            const info = await this.imageRepo.update(
                this.selfInfo.project || "arbour",
                this.selfInfo.service || "arbour",
                this.selfInfo.imageRef,
                this.selfInfo.imageId,
            );
            if (!info.remoteDigest) {
                return this.updateAvailable;
            }
            this.remoteImageDigest = info.remoteDigest;
            this.updateAvailable = info.isImageUpdateAvailable();
            if (this.updateAvailable) {
                this.server.notificationManager
                    ?.notifySelfUpdate({
                        state: "available",
                        remoteDigest: this.remoteImageDigest,
                    })
                    .catch(() => {});
            }
            return this.updateAvailable;
        } catch (e) {
            log.warn("selfUpdate", `Failed to check remote Arbour image digest: ${e}`);
            return this.updateAvailable;
        }
    }

    protected async getLocalRepoDigests(imageId: string): Promise<string[]> {
        const res = await this.docker.exec(
            ["image", "inspect", imageId, "--format", "{{json .RepoDigests}}"],
            { timeoutMs: 10_000 },
        );
        if (res.exitCode !== 0 || !res.stdout.trim()) {
            return [];
        }
        try {
            const parsed = JSON.parse(res.stdout.trim());
            return Array.isArray(parsed) ? (parsed as string[]) : [];
        } catch {
            return [];
        }
    }

    /**
     * Called by periodic image update checks (immediate mode) or cron (scheduled mode).
     */
    async checkAndAutoUpdate(trigger: EventTrigger): Promise<void> {
        const settings = await this.getSettings();
        if (!settings.enabled) {
            return;
        }
        if (trigger === "immediate" && settings.mode !== "immediate") {
            return;
        }
        if (trigger === "scheduled" && settings.mode !== "scheduled") {
            return;
        }
        await this.triggerFleetSelfUpdate(trigger, { force: false });
    }

    /**
     * Return local instance's self-update status (also called by hub on remote agents).
     */
    async getLocalStatus(): Promise<HostSelfUpdateStatus> {
        const support = validateSelfUpdateSupport(this.selfInfo);
        const failedDigest = await this.getFailedDigest();
        const lastResult = await this.getLastResult();
        return {
            hostId: "local",
            hostName: "Local",
            isLocal: true,
            online: true,
            supported: support.supported,
            unsupportedReason: support.reason,
            version: this.server.packageJSON?.version,
            currentImage: this.selfInfo?.imageRef || undefined,
            currentImageId: this.selfInfo?.imageId || undefined,
            updateAvailable: this.updateAvailable,
            remoteImageDigest: this.remoteImageDigest || undefined,
            failedDigest,
            inProgress: this.inProgress,
            lastResult,
        };
    }

    /**
     * Return self-update status across local (main) + all configured connected hosts.
     */
    async getFleetStatus(): Promise<HostSelfUpdateStatus[]> {
        await this.checkSelfImageUpdate();
        const hosts = this.server.hostPool.listHosts();
        const localHost = hosts.find((h) => h.isLocal);
        const localStatus = await this.getLocalStatus();
        if (localHost) {
            localStatus.hostName = localHost.name;
        }

        const remoteHosts = hosts.filter((h) => !h.isLocal);
        const remoteStatuses = await Promise.all(
            remoteHosts.map(async (host): Promise<HostSelfUpdateStatus> => {
                if (host.status !== "online") {
                    return {
                        hostId: host.endpoint,
                        hostName: host.name,
                        isLocal: false,
                        online: false,
                        supported: false,
                        unsupportedReason: `Host is ${host.status}.`,
                        updateAvailable: false,
                        inProgress: false,
                    };
                }
                try {
                    const res = await this.server.hostPool.callHost<{
                        ok: boolean;
                        status?: HostSelfUpdateStatus;
                    }>(host.endpoint, "getSelfUpdateStatus", [], 10_000);
                    if (res?.status) {
                        return {
                            ...res.status,
                            hostId: host.endpoint,
                            hostName: host.name,
                            isLocal: false,
                            online: true,
                        };
                    }
                } catch (e) {
                    return {
                        hostId: host.endpoint,
                        hostName: host.name,
                        isLocal: false,
                        online: false,
                        supported: false,
                        unsupportedReason: e instanceof Error ? e.message : String(e),
                        updateAvailable: false,
                        inProgress: false,
                    };
                }
                return {
                    hostId: host.endpoint,
                    hostName: host.name,
                    isLocal: false,
                    online: true,
                    supported: false,
                    unsupportedReason: "Remote agent does not report self-update status.",
                    updateAvailable: false,
                    inProgress: false,
                };
            }),
        );

        return [localStatus, ...remoteStatuses];
    }

    /**
     * Trigger a safe self-update on THIS instance only (used directly on main or via agent RPC).
     */
    async triggerLocalSelfUpdate(
        trigger: EventTrigger,
        options?: { force?: boolean },
    ): Promise<LaunchSelfUpdateResult | { status: "skipped" | "unsupported"; reason: string }> {
        const support = validateSelfUpdateSupport(this.selfInfo);
        if (!support.supported || !this.selfInfo) {
            return {
                status: "unsupported",
                reason: support.reason ?? "Self-update is not supported.",
            };
        }

        if (this.inProgress) {
            return { status: "skipped", reason: "A self-update is already in progress." };
        }

        await this.checkSelfImageUpdate();
        const failedDigest = await this.getFailedDigest();
        if (
            !options?.force &&
            failedDigest &&
            this.remoteImageDigest &&
            failedDigest === this.remoteImageDigest
        ) {
            log.warn(
                "selfUpdate",
                `Skipping auto self-update for previously rolled-back digest ${failedDigest}`,
            );
            return {
                status: "skipped",
                reason: `Skipping previously rolled-back image digest (${failedDigest}).`,
            };
        }

        this.inProgress = true;
        try {
            const res = await this.performLocalLaunch({
                selfInfo: this.selfInfo,
                dataDir: this.server.config.dataDir,
                trigger,
                toImageDigest: this.remoteImageDigest || undefined,
                docker: this.docker,
            });
            if (res.status === "up_to_date") {
                this.updateAvailable = false;
                this.inProgress = false;
            }
            return res;
        } catch (e) {
            this.inProgress = false;
            throw e;
        }
    }

    protected async performLocalLaunch(
        params: Parameters<typeof launchSelfUpdate>[0],
    ): Promise<LaunchSelfUpdateResult> {
        return await launchSelfUpdate(params);
    }

    /**
     * Orchestrate a fleet-wide self-update:
     * 1. Update main instance FIRST (persisting a pending rollout for agents).
     * 2. Once main restarts healthy (or if main was already up to date),
     *    update connected hosts sequentially.
     */
    async triggerFleetSelfUpdate(
        trigger: EventTrigger,
        options?: { force?: boolean },
    ): Promise<FleetSelfUpdateOutcome> {
        const support = validateSelfUpdateSupport(this.selfInfo);

        if (support.supported) {
            await this.checkSelfImageUpdate();
            const failedDigest = await this.getFailedDigest();
            const suppressed =
                !options?.force &&
                Boolean(
                    failedDigest &&
                    this.remoteImageDigest &&
                    failedDigest === this.remoteImageDigest,
                );

            if (suppressed) {
                return { mainStatus: "skipped", agents: [] };
            }

            if (this.updateAvailable || options?.force) {
                // Persist pending rollout BEFORE handing off to helper so that after
                // main restarts healthy, it automatically updates connected hosts.
                const pending: PendingRolloutState = {
                    targetDigest: this.remoteImageDigest || undefined,
                    trigger,
                    force: Boolean(options?.force),
                    requestedAt: Date.now(),
                };
                await Settings.set(SETTING_PENDING_ROLLOUT, pending, "self-update");

                try {
                    const localRes = await this.triggerLocalSelfUpdate(trigger, options);
                    if (localRes.status === "handed_off") {
                        return { mainStatus: "handed_off", agents: [] };
                    }
                    // Main was already up to date or skipped; clear pending marker and update agents now
                    await Settings.set(SETTING_PENDING_ROLLOUT, "", "self-update");
                    if (localRes.status === "skipped") {
                        return { mainStatus: "skipped", agents: [] };
                    }
                } catch (e) {
                    await Settings.set(SETTING_PENDING_ROLLOUT, "", "self-update");
                    throw e;
                }
            }
        }

        const agents = await this.rolloutToConnectedHosts(trigger, options);
        return {
            mainStatus: support.supported ? "up_to_date" : "unsupported",
            agents,
        };
    }

    /**
     * Sequentially trigger self-updates on all online connected hosts.
     */
    async rolloutToConnectedHosts(
        trigger: EventTrigger,
        options?: { force?: boolean },
    ): Promise<FleetSelfUpdateOutcome["agents"]> {
        const remoteHosts = this.server.hostPool.listHosts().filter((h) => !h.isLocal);
        const results: FleetSelfUpdateOutcome["agents"] = [];

        for (const host of remoteHosts) {
            if (host.status !== "online") {
                results.push({
                    hostId: host.endpoint,
                    hostName: host.name,
                    status: "skipped",
                    reason: `Host is ${host.status}.`,
                });
                continue;
            }

            try {
                const triggerRes = await this.server.hostPool.callHost<{
                    ok: boolean;
                    result?: { status: string; reason?: string };
                }>(
                    host.endpoint,
                    "triggerSelfUpdate",
                    [trigger, Boolean(options?.force)],
                    SELF_UPDATE_PULL_TIMEOUT_MS + 30_000,
                );

                const status = triggerRes?.result?.status;
                if (status === "up_to_date") {
                    results.push({
                        hostId: host.endpoint,
                        hostName: host.name,
                        status: "up_to_date",
                    });
                    continue;
                }
                if (status === "unsupported") {
                    results.push({
                        hostId: host.endpoint,
                        hostName: host.name,
                        status: "unsupported",
                        reason: triggerRes?.result?.reason,
                    });
                    continue;
                }
                if (status === "skipped") {
                    results.push({
                        hostId: host.endpoint,
                        hostName: host.name,
                        status: "skipped",
                        reason: triggerRes?.result?.reason,
                    });
                    continue;
                }

                // Handed off to agent's helper container — wait for agent to restart & report result
                const finalStatus = await this.waitForAgentSelfUpdateResult(host.endpoint);
                results.push({
                    hostId: host.endpoint,
                    hostName: host.name,
                    status: finalStatus.status,
                    reason: finalStatus.reason,
                });
            } catch (e) {
                results.push({
                    hostId: host.endpoint,
                    hostName: host.name,
                    status: "failed",
                    reason: e instanceof Error ? e.message : String(e),
                });
            }
        }

        return results;
    }

    protected async waitForAgentSelfUpdateResult(
        endpoint: string,
    ): Promise<{ status: "succeeded" | "rolled_back" | "failed"; reason?: string }> {
        const deadline = Date.now() + AGENT_UPDATE_WAIT_TIMEOUT_MS;
        const startedAt = Date.now();

        // Give the agent a moment to stop and start its replacement container
        await this.sleep(4_000);

        while (Date.now() < deadline) {
            try {
                const res = await this.server.hostPool.callHost<{
                    ok: boolean;
                    status?: HostSelfUpdateStatus;
                }>(endpoint, "getSelfUpdateStatus", [], 5_000);
                const last = res?.status?.lastResult;
                if (last && last.timestamp >= startedAt - 10_000) {
                    return { status: last.status, reason: last.reason };
                }
            } catch {
                // Expected while agent container is restarting
            }
            await this.sleep(AGENT_POLL_INTERVAL_MS);
        }

        return {
            status: "failed",
            reason: "Timed out waiting for remote host to reconnect after self-update.",
        };
    }

    protected sleep(ms: number): Promise<void> {
        return new Promise((r) => setTimeout(r, ms));
    }
}
