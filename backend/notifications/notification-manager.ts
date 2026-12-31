import { eq } from "drizzle-orm";
import { getDb } from "../db/index";
import { stackNotification as stackNotificationTable } from "../db/schema";
import { log } from "../log";
import { Settings } from "../settings";
import { ValidationError } from "../util-server";
import type { ArbourServer } from "../arbour-server";
import type { ArbourSocket } from "../util-server";
import {
    createDefaultNotificationSettings,
    NOTIFICATION_EVENT_KEYS,
    toPublicNotificationSettings,
    type NotificationPayload,
    type NotificationProviderType,
    type NotificationSettings,
    type NotificationSettingsPublic,
    type NotificationSettingsUpdate,
    type NtfyAuthType,
    type NtfyPriority,
    type StackNotificationSettings,
    type TestNotificationResult,
    type WebhookHeader,
} from "../../common/notifications";
import { validateHttpUrl, type NotificationProvider, type ProviderSendOptions } from "./provider";
import { NtfyProvider, validateNtfyTopic } from "./ntfy-provider";
import { WebhookProvider } from "./webhook-provider";
import {
    DockerEventMonitor,
    type DockerEventMonitorOptions,
    type DockerMonitorEvent,
} from "./docker-event-monitor";

const SETTING_KEY = "notificationsConfig";
const SETTING_TYPE = "notifications";
const VALID_AUTH_TYPES = new Set<NtfyAuthType>(["none", "token", "basic"]);
const VALID_PRIORITIES = new Set<NtfyPriority>(["auto", "min", "low", "default", "high", "urgent"]);

export interface NotificationManagerOptions {
    hostOfflineGraceMs?: number;
    fetchImpl?: typeof fetch;
    now?: () => number;
    dockerMonitorOptions?: DockerEventMonitorOptions;
}

export class NotificationManager {
    private readonly server: ArbourServer;
    private readonly providers: Map<NotificationProviderType, NotificationProvider>;
    private readonly fetchImpl?: typeof fetch;
    private readonly now: () => number;
    private readonly hostOfflineGraceMs: number;
    private readonly dockerMonitor: DockerEventMonitor;

    private hubSubscribers: Set<ArbourSocket> = new Set();
    /** Cooldown tracking for noisy repeating container events (`${host}:${stack}:${service}:${event}` -> last sent ms). */
    private cooldownMap: Map<string, number> = new Map();
    /** Dedupe set for image updates available (`${host}:${stack}:${service}:${digest}`). */
    private notifiedImageDigests: Set<string> = new Set();
    /** Dedupe set for self-update available (`${host}:${digest}`). */
    private notifiedSelfUpdateDigests: Set<string> = new Set();
    /** Grace timers before firing host offline alerts (`endpoint` -> timer). */
    private hostOfflineTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
    /** Endpoints for which we already fired a host offline alert (so reconnect emits back online). */
    private alertedOfflineHosts: Set<string> = new Set();
    /** Track whether a host has ever been seen online in this session (avoid alerting offline on cold start for never-reached hosts until first online, or handle cleanly). */
    private seenOnlineHosts: Set<string> = new Set();

    constructor(server: ArbourServer, options?: NotificationManagerOptions) {
        this.server = server;
        this.fetchImpl = options?.fetchImpl;
        this.now = options?.now ?? (() => Date.now());
        this.hostOfflineGraceMs = options?.hostOfflineGraceMs ?? 15_000;

        const ntfy = new NtfyProvider();
        const webhook = new WebhookProvider();
        this.providers = new Map<NotificationProviderType, NotificationProvider>([
            [ntfy.type, ntfy],
            [webhook.type, webhook],
        ]);

        this.dockerMonitor = new DockerEventMonitor(
            (ev) => {
                this.handleDockerMonitorEvent(ev).catch((err) => {
                    log.error("notifications", `Failed handling Docker monitor event: ${err}`);
                });
            },
            {
                now: this.now,
                ...options?.dockerMonitorOptions,
            },
        );
    }

    async init(): Promise<void> {
        await this.syncMonitoringState();
        log.info("notifications", "Notification manager initialized");
    }

    stop(): void {
        this.dockerMonitor.stop();
        for (const timer of this.hostOfflineTimers.values()) {
            clearTimeout(timer);
        }
        this.hostOfflineTimers.clear();
        this.hubSubscribers.clear();
    }

    // -------------------------------------------------------------------------
    // Settings CRUD
    // -------------------------------------------------------------------------

    async getSettings(): Promise<NotificationSettings> {
        const stored = (await Settings.get(SETTING_KEY)) as Partial<NotificationSettings> | null;
        return this.normalizeStoredSettings(stored);
    }

    async getPublicSettings(): Promise<NotificationSettingsPublic> {
        const settings = await this.getSettings();
        return toPublicNotificationSettings(settings);
    }

    async isEnabled(): Promise<boolean> {
        const settings = await this.getSettings();
        return settings.enabled;
    }

    async setSettings(update: NotificationSettingsUpdate): Promise<NotificationSettingsPublic> {
        const current = await this.getSettings();
        const merged = this.mergeAndValidateSettings(current, update);

        await Settings.set(SETTING_KEY, merged as unknown as Record<string, unknown>, SETTING_TYPE);
        await this.syncMonitoringState();

        // Broadcast updated `notificationsEnabled` info to all connected browser clients
        this.broadcastEnabledInfo(merged.enabled);

        return toPublicNotificationSettings(merged);
    }

    private normalizeStoredSettings(
        stored: Partial<NotificationSettings> | null | undefined,
    ): NotificationSettings {
        const defaults = createDefaultNotificationSettings();
        if (!stored || typeof stored !== "object") {
            return defaults;
        }

        const events = { ...defaults.events };
        if (stored.events && typeof stored.events === "object") {
            for (const key of NOTIFICATION_EVENT_KEYS) {
                if (typeof stored.events[key] === "boolean") {
                    events[key] = stored.events[key];
                }
            }
        }

        const ntfy = {
            ...defaults.ntfy,
            ...(stored.ntfy && typeof stored.ntfy === "object" ? stored.ntfy : {}),
        };
        if (!VALID_AUTH_TYPES.has(ntfy.authType)) {
            ntfy.authType = "none";
        }
        if (!VALID_PRIORITIES.has(ntfy.priority)) {
            ntfy.priority = "auto";
        }

        const webhookRaw: Partial<NotificationSettings["webhook"]> =
            stored.webhook && typeof stored.webhook === "object" ? stored.webhook : {};
        const webhook = {
            ...defaults.webhook,
            ...webhookRaw,
            customHeaders: Array.isArray(webhookRaw.customHeaders)
                ? webhookRaw.customHeaders
                      .filter(
                          (h: unknown): h is WebhookHeader =>
                              Boolean(h) &&
                              typeof (h as WebhookHeader).name === "string" &&
                              typeof (h as WebhookHeader).value === "string",
                      )
                      .map((h: WebhookHeader) => ({ name: h.name, value: h.value }))
                : [],
        };

        const cooldownMinutes =
            typeof stored.cooldownMinutes === "number" &&
            Number.isFinite(stored.cooldownMinutes) &&
            stored.cooldownMinutes >= 0
                ? Math.floor(stored.cooldownMinutes)
                : defaults.cooldownMinutes;

        return {
            enabled: Boolean(stored.enabled),
            cooldownMinutes,
            events,
            ntfy,
            webhook,
        };
    }

    private mergeAndValidateSettings(
        current: NotificationSettings,
        update: NotificationSettingsUpdate,
        options?: { allowUnvalidatedDisabled?: boolean },
    ): NotificationSettings {
        if (!update || typeof update !== "object") {
            throw new ValidationError("Notification settings must be an object");
        }

        const enabled = update.enabled !== undefined ? Boolean(update.enabled) : current.enabled;

        let cooldownMinutes = current.cooldownMinutes;
        if (update.cooldownMinutes !== undefined) {
            if (
                typeof update.cooldownMinutes !== "number" ||
                !Number.isFinite(update.cooldownMinutes) ||
                update.cooldownMinutes < 0 ||
                update.cooldownMinutes > 1440
            ) {
                throw new ValidationError("Cooldown minutes must be a number between 0 and 1440");
            }
            cooldownMinutes = Math.floor(update.cooldownMinutes);
        }

        const events = { ...current.events };
        if (update.events !== undefined) {
            if (typeof update.events !== "object" || update.events === null) {
                throw new ValidationError("events must be an object");
            }
            for (const key of NOTIFICATION_EVENT_KEYS) {
                if (update.events[key] !== undefined) {
                    if (typeof update.events[key] !== "boolean") {
                        throw new ValidationError(`Event toggle '${key}' must be a boolean`);
                    }
                    events[key] = update.events[key]!;
                }
            }
        }

        const ntfy = { ...current.ntfy };
        if (update.ntfy !== undefined) {
            if (typeof update.ntfy !== "object" || update.ntfy === null) {
                throw new ValidationError("ntfy settings must be an object");
            }
            const u = update.ntfy;
            if (u.enabled !== undefined) {
                ntfy.enabled = Boolean(u.enabled);
            }
            if (u.serverUrl !== undefined) {
                if (typeof u.serverUrl !== "string") {
                    throw new ValidationError("ntfy serverUrl must be a string");
                }
                ntfy.serverUrl = u.serverUrl.trim();
            }
            if (u.topic !== undefined) {
                if (typeof u.topic !== "string") {
                    throw new ValidationError("ntfy topic must be a string");
                }
                ntfy.topic = u.topic.trim();
            }
            if (u.authType !== undefined) {
                if (!VALID_AUTH_TYPES.has(u.authType)) {
                    throw new ValidationError(`Invalid ntfy authType: ${String(u.authType)}`);
                }
                ntfy.authType = u.authType;
            }
            if (u.token !== undefined) {
                if (typeof u.token !== "string") {
                    throw new ValidationError("ntfy token must be a string");
                }
                ntfy.token = u.token.trim();
            }
            if (u.username !== undefined) {
                if (typeof u.username !== "string") {
                    throw new ValidationError("ntfy username must be a string");
                }
                ntfy.username = u.username.trim();
            }
            if (u.password !== undefined) {
                if (typeof u.password !== "string") {
                    throw new ValidationError("ntfy password must be a string");
                }
                ntfy.password = u.password;
            }
            if (u.priority !== undefined) {
                if (!VALID_PRIORITIES.has(u.priority)) {
                    throw new ValidationError(`Invalid ntfy priority: ${String(u.priority)}`);
                }
                ntfy.priority = u.priority;
            }
            if (u.clickBaseUrl !== undefined) {
                if (typeof u.clickBaseUrl !== "string") {
                    throw new ValidationError("ntfy clickBaseUrl must be a string");
                }
                ntfy.clickBaseUrl = u.clickBaseUrl.trim().replace(/\/+$/, "");
            }
        }

        const webhook = {
            ...current.webhook,
            customHeaders: current.webhook.customHeaders.map((h) => ({ ...h })),
        };
        if (update.webhook !== undefined) {
            if (typeof update.webhook !== "object" || update.webhook === null) {
                throw new ValidationError("webhook settings must be an object");
            }
            const u = update.webhook;
            if (u.enabled !== undefined) {
                webhook.enabled = Boolean(u.enabled);
            }
            if (u.url !== undefined) {
                if (typeof u.url !== "string") {
                    throw new ValidationError("webhook url must be a string");
                }
                webhook.url = u.url.trim();
            }
            if (u.authHeader !== undefined) {
                if (typeof u.authHeader !== "string") {
                    throw new ValidationError("webhook authHeader must be a string");
                }
                webhook.authHeader = u.authHeader.trim();
            }
            if (u.signingSecret !== undefined) {
                if (typeof u.signingSecret !== "string") {
                    throw new ValidationError("webhook signingSecret must be a string");
                }
                webhook.signingSecret = u.signingSecret;
            }
            if (u.customHeaders !== undefined) {
                if (!Array.isArray(u.customHeaders)) {
                    throw new ValidationError("webhook customHeaders must be an array");
                }
                if (u.customHeaders.length > 20) {
                    throw new ValidationError("At most 20 custom webhook headers are allowed");
                }
                const cleaned: WebhookHeader[] = [];
                for (const h of u.customHeaders) {
                    if (
                        !h ||
                        typeof h !== "object" ||
                        typeof h.name !== "string" ||
                        typeof h.value !== "string"
                    ) {
                        throw new ValidationError(
                            "Each custom header must have string name and value",
                        );
                    }
                    const name = h.name.trim();
                    if (!name) {
                        continue;
                    }
                    if (/[\r\n:]/.test(name)) {
                        throw new ValidationError(`Invalid header name: ${name}`);
                    }
                    cleaned.push({ name, value: h.value.trim() });
                }
                webhook.customHeaders = cleaned;
            }
        }

        // Validate enabled provider fields (or non-empty URLs)
        const strict = !(options?.allowUnvalidatedDisabled && !enabled);
        if (strict && ntfy.enabled) {
            validateHttpUrl(ntfy.serverUrl, "ntfy Server URL");
            validateNtfyTopic(ntfy.topic);
            if (ntfy.clickBaseUrl) {
                validateHttpUrl(ntfy.clickBaseUrl, "ntfy Click Base URL");
            }
        } else if (ntfy.clickBaseUrl) {
            validateHttpUrl(ntfy.clickBaseUrl, "ntfy Click Base URL");
        }

        if (strict && webhook.enabled) {
            validateHttpUrl(webhook.url, "Webhook URL");
        }

        return {
            enabled,
            cooldownMinutes,
            events,
            ntfy,
            webhook,
        };
    }

    // -------------------------------------------------------------------------
    // Per-stack Mute Settings
    // -------------------------------------------------------------------------

    isStackMuted(stackName: string): boolean {
        try {
            const row = getDb()
                .select({ muted: stackNotificationTable.muted })
                .from(stackNotificationTable)
                .where(eq(stackNotificationTable.stackName, stackName))
                .get();
            return Boolean(row?.muted);
        } catch {
            return false;
        }
    }

    getStackSettings(stackName: string): StackNotificationSettings {
        return { muted: this.isStackMuted(stackName) };
    }

    setStackMuted(stackName: string, muted: boolean): StackNotificationSettings {
        if (typeof stackName !== "string" || !stackName.trim()) {
            throw new ValidationError("Stack name must be a non-empty string");
        }
        if (typeof muted !== "boolean") {
            throw new ValidationError("muted must be a boolean");
        }
        getDb()
            .insert(stackNotificationTable)
            .values({ stackName, muted })
            .onConflictDoUpdate({
                target: stackNotificationTable.stackName,
                set: { muted },
            })
            .run();
        return { muted };
    }

    deleteStackMute(stackName: string): void {
        try {
            getDb()
                .delete(stackNotificationTable)
                .where(eq(stackNotificationTable.stackName, stackName))
                .run();
        } catch (err) {
            log.debug("notifications", `Failed deleting mute for stack '${stackName}': ${err}`);
        }
    }

    // -------------------------------------------------------------------------
    // Intentional Operation Suppression (delegates to DockerEventMonitor)
    // -------------------------------------------------------------------------

    beginIntentionalOp(stackName: string, serviceName = ""): () => void {
        return this.dockerMonitor.beginIntentionalOp(stackName, serviceName);
    }

    async runIntentionalOp<T>(
        stackName: string,
        serviceName: string,
        fn: () => Promise<T>,
    ): Promise<T> {
        const release = this.beginIntentionalOp(stackName, serviceName);
        try {
            return await fn();
        } finally {
            release();
        }
    }

    // -------------------------------------------------------------------------
    // Hub-Agent Forwarding & Monitoring Lifecycle
    // -------------------------------------------------------------------------

    registerHubSubscriber(socket: ArbourSocket): void {
        this.hubSubscribers.add(socket);
        socket.once("disconnect", () => {
            this.unregisterHubSubscriber(socket);
        });
        this.syncMonitoringState().catch((err) => {
            log.error("notifications", `Failed syncing monitor state on hub subscribe: ${err}`);
        });
    }

    unregisterHubSubscriber(socket: ArbourSocket): void {
        if (this.hubSubscribers.delete(socket)) {
            this.syncMonitoringState().catch((err) => {
                log.error(
                    "notifications",
                    `Failed syncing monitor state on hub unsubscribe: ${err}`,
                );
            });
        }
    }

    async syncMonitoringState(): Promise<void> {
        const enabled = await this.isEnabled();
        const shouldMonitorDocker = enabled || this.hubSubscribers.size > 0;
        if (shouldMonitorDocker) {
            this.dockerMonitor.start();
        } else {
            this.dockerMonitor.stop();
        }

        if (enabled) {
            this.server.hostPool?.startNotificationMonitoring();
        } else {
            this.server.hostPool?.stopNotificationMonitoring();
            for (const timer of this.hostOfflineTimers.values()) {
                clearTimeout(timer);
            }
            this.hostOfflineTimers.clear();
            this.alertedOfflineHosts.clear();
        }
    }

    private broadcastEnabledInfo(enabled: boolean): void {
        if (!this.server.io?.sockets?.sockets) {
            return;
        }
        for (const rawSocket of this.server.io.sockets.sockets.values()) {
            const arbourSocket = rawSocket as ArbourSocket;
            if (arbourSocket.userID) {
                this.server.sendInfo(arbourSocket).catch(() => {});
            }
        }
        log.debug("notifications", `Broadcast notificationsEnabled=${enabled}`);
    }

    getLocalHostName(): string {
        try {
            const hosts = this.server.hostPool?.listHosts?.() ?? [];
            const local = hosts.find((h) => h.isLocal);
            return local?.name || "Local";
        } catch {
            return "Local";
        }
    }

    // -------------------------------------------------------------------------
    // Event Emitters (Local + Remote + Host Status)
    // -------------------------------------------------------------------------

    async notifyLocalEvent(
        input: Omit<NotificationPayload, "host" | "timestamp" | "stackMuted">,
    ): Promise<void> {
        const hostName = this.getLocalHostName();
        const stackMuted = input.stack ? this.isStackMuted(input.stack) : false;

        const payload: NotificationPayload = {
            ...input,
            host: hostName,
            timestamp: new Date(this.now()).toISOString(),
            stackMuted,
        };

        // Forward to any subscribed hub(s)
        if (this.hubSubscribers.size > 0) {
            for (const sub of this.hubSubscribers) {
                try {
                    sub.emit("notificationEvent", payload);
                } catch {
                    // ignore disconnected subscriber
                }
            }
        }

        await this.dispatchPayload(payload, "local");
    }

    async handleRemoteEvent(
        hostName: string,
        hostEndpoint: string,
        payload: NotificationPayload,
    ): Promise<void> {
        if (!payload || typeof payload !== "object" || typeof payload.event !== "string") {
            return;
        }
        const normalized: NotificationPayload = {
            ...payload,
            host: hostName || hostEndpoint,
            hostEndpoint,
            timestamp: payload.timestamp || new Date(this.now()).toISOString(),
        };
        await this.dispatchPayload(normalized, hostEndpoint);
    }

    onHostStatusChange(
        endpoint: string,
        hostName: string,
        status: "online" | "offline" | "connecting",
    ): void {
        if (status === "online") {
            this.seenOnlineHosts.add(endpoint);
            const pendingTimer = this.hostOfflineTimers.get(endpoint);
            if (pendingTimer) {
                clearTimeout(pendingTimer);
                this.hostOfflineTimers.delete(endpoint);
            }
            if (this.alertedOfflineHosts.has(endpoint)) {
                this.alertedOfflineHosts.delete(endpoint);
                const payload: NotificationPayload = {
                    event: "hostStatus",
                    severity: "success",
                    title: `Host Back Online: ${hostName}`,
                    message: `Remote Arbour host '${hostName}' (${endpoint}) is back online.`,
                    host: hostName,
                    hostEndpoint: endpoint,
                    details: { status: "online" },
                    timestamp: new Date(this.now()).toISOString(),
                };
                this.dispatchPayload(payload, endpoint).catch((err) => {
                    log.error("notifications", `Failed sending host online alert: ${err}`);
                });
            }
            return;
        }

        if (status === "offline") {
            // Only alert if we had previously established a connection or no timer is pending
            if (!this.seenOnlineHosts.has(endpoint) && this.alertedOfflineHosts.has(endpoint)) {
                return;
            }
            if (this.alertedOfflineHosts.has(endpoint) || this.hostOfflineTimers.has(endpoint)) {
                return;
            }
            const timer = setTimeout(() => {
                this.hostOfflineTimers.delete(endpoint);
                this.alertedOfflineHosts.add(endpoint);
                const payload: NotificationPayload = {
                    event: "hostStatus",
                    severity: "error",
                    title: `Host Offline: ${hostName}`,
                    message: `Remote Arbour host '${hostName}' (${endpoint}) is unreachable.`,
                    host: hostName,
                    hostEndpoint: endpoint,
                    details: { status: "offline" },
                    timestamp: new Date(this.now()).toISOString(),
                };
                this.dispatchPayload(payload, endpoint).catch((err) => {
                    log.error("notifications", `Failed sending host offline alert: ${err}`);
                });
            }, this.hostOfflineGraceMs);
            timer.unref?.();
            this.hostOfflineTimers.set(endpoint, timer);
        }
    }

    /**
     * Convenience helper for image updates available (deduped once per remote digest).
     */
    async notifyImageUpdateAvailable(
        stackName: string,
        serviceName: string,
        image: string,
        remoteDigest: string,
    ): Promise<void> {
        const dedupeKey = `local:${stackName}:${serviceName}:${remoteDigest || image}`;
        if (this.notifiedImageDigests.has(dedupeKey)) {
            return;
        }
        this.notifiedImageDigests.add(dedupeKey);
        await this.notifyLocalEvent({
            event: "imageUpdateAvailable",
            severity: "info",
            title: `Update Available: ${stackName}/${serviceName}`,
            message: `A new image update is available for ${stackName}/${serviceName} (${image}).`,
            stack: stackName,
            service: serviceName,
            details: { image, remoteDigest },
        });
    }

    /**
     * Convenience helper for automated stack/service updates.
     */
    async notifyUpdateOutcome(params: {
        stackName: string;
        serviceName?: string;
        trigger: string;
        success: boolean;
        errorMessage?: string;
    }): Promise<void> {
        // Skip manual UI clicks per specification
        if (params.trigger === "manual") {
            return;
        }
        const target = params.serviceName
            ? `${params.stackName}/${params.serviceName}`
            : params.stackName;
        if (params.success) {
            await this.notifyLocalEvent({
                event: "updateSucceeded",
                severity: "success",
                title: `Update Succeeded: ${target}`,
                message: `Automated update (${params.trigger}) succeeded for ${target}.`,
                stack: params.stackName,
                service: params.serviceName || undefined,
                trigger: params.trigger,
            });
        } else {
            await this.notifyLocalEvent({
                event: "updateFailed",
                severity: "error",
                title: `Update Failed: ${target}`,
                message: `Automated update (${params.trigger}) failed for ${target}${params.errorMessage ? `: ${params.errorMessage}` : ""}.`,
                stack: params.stackName,
                service: params.serviceName || undefined,
                trigger: params.trigger,
                details: params.errorMessage ? { error: params.errorMessage } : undefined,
            });
        }
    }

    /**
     * Convenience helper for automated stack/service up & down (API/MCP/automated).
     */
    async notifyStackLifecycle(params: {
        stackName: string;
        serviceName?: string;
        action: string;
        trigger: string;
    }): Promise<void> {
        if (params.trigger === "manual") {
            return;
        }
        const target = params.serviceName
            ? `${params.stackName}/${params.serviceName}`
            : params.stackName;
        const isDown = params.action === "stop" || params.action === "down";
        await this.notifyLocalEvent({
            event: "stackUpDown",
            severity: isDown ? "warning" : "info",
            title: `${isDown ? "Stopped" : "Started"}: ${target}`,
            message: `${target} ${params.action} triggered via ${params.trigger}.`,
            stack: params.stackName,
            service: params.serviceName || undefined,
            trigger: params.trigger,
            details: { action: params.action },
        });
    }

    /**
     * Convenience helper for Arbour self-update events.
     */
    async notifySelfUpdate(params: {
        state: "available" | "succeeded" | "failed" | "rolled_back";
        trigger?: string;
        remoteDigest?: string;
        reason?: string;
    }): Promise<void> {
        if (params.trigger === "manual") {
            return;
        }
        if (params.state === "available") {
            const key = `local:${params.remoteDigest || "latest"}`;
            if (this.notifiedSelfUpdateDigests.has(key)) {
                return;
            }
            this.notifiedSelfUpdateDigests.add(key);
            await this.notifyLocalEvent({
                event: "selfUpdate",
                severity: "info",
                title: "Arbour Update Available",
                message: "A newer Arbour container image is available for self-update.",
                details: { state: "available", remoteDigest: params.remoteDigest },
            });
            return;
        }

        if (params.state === "succeeded") {
            await this.notifyLocalEvent({
                event: "selfUpdate",
                severity: "success",
                title: "Arbour Self-Update Succeeded",
                message: `Arbour self-update (${params.trigger ?? "auto"}) completed successfully.`,
                trigger: params.trigger,
                details: { state: "succeeded" },
            });
            return;
        }

        await this.notifyLocalEvent({
            event: "selfUpdate",
            severity: "error",
            title: `Arbour Self-Update ${params.state === "rolled_back" ? "Rolled Back" : "Failed"}`,
            message: `Arbour self-update (${params.trigger ?? "auto"}) ${params.state}${params.reason ? `: ${params.reason}` : ""}.`,
            trigger: params.trigger,
            details: { state: params.state, reason: params.reason },
        });
    }

    // -------------------------------------------------------------------------
    // Test Notification
    // -------------------------------------------------------------------------

    async testProvider(
        providerType: NotificationProviderType,
        draftUpdate?: NotificationSettingsUpdate,
    ): Promise<TestNotificationResult> {
        const provider = this.providers.get(providerType);
        if (!provider) {
            throw new ValidationError(`Unknown notification provider: ${String(providerType)}`);
        }

        const current = await this.getSettings();
        const effective = draftUpdate
            ? this.mergeAndValidateSettings(current, draftUpdate, {
                  allowUnvalidatedDisabled: true,
              })
            : current;

        // Validate the specific provider being tested even if currently toggled off in draft
        if (providerType === "ntfy") {
            validateHttpUrl(effective.ntfy.serverUrl, "ntfy Server URL");
            validateNtfyTopic(effective.ntfy.topic);
        } else if (providerType === "webhook") {
            validateHttpUrl(effective.webhook.url, "Webhook URL");
        }

        const hostName = this.getLocalHostName();
        const payload: NotificationPayload = {
            event: "test",
            severity: "info",
            title: `Arbour Test Notification (${hostName})`,
            message: `This is a test notification from Arbour on host '${hostName}'.`,
            host: hostName,
            timestamp: new Date(this.now()).toISOString(),
        };

        const sendOpts: ProviderSendOptions = {
            fetchImpl: this.fetchImpl,
            appVersion: String(this.server.packageJSON?.version ?? "0.0.0"),
        };

        const result = await provider.send(payload, effective, sendOpts);
        return {
            ok: result.ok,
            provider: providerType,
            statusCode: result.statusCode,
            message: result.message,
        };
    }

    // -------------------------------------------------------------------------
    // Internal Dispatch & Cooldown
    // -------------------------------------------------------------------------

    private async handleDockerMonitorEvent(ev: DockerMonitorEvent): Promise<void> {
        await this.notifyLocalEvent({
            event: ev.event,
            severity: ev.severity,
            title: ev.title,
            message: ev.message,
            stack: ev.stack,
            service: ev.service,
            container: ev.container,
            trigger: "docker",
            details: ev.details,
        });
    }

    private async dispatchPayload(payload: NotificationPayload, hostKey: string): Promise<void> {
        const settings = await this.getSettings();
        if (!settings.enabled) {
            return;
        }

        // Per-stack mute check
        if (payload.stack && payload.stackMuted) {
            log.debug(
                "notifications",
                `Skipping muted stack '${payload.stack}' for event '${payload.event}'`,
            );
            return;
        }

        if (payload.event !== "test" && !settings.events[payload.event]) {
            return;
        }

        // Remote image update / self-update dedupe on hub
        if (hostKey !== "local") {
            if (payload.event === "imageUpdateAvailable" && payload.stack && payload.service) {
                const digest = String(
                    payload.details?.remoteDigest || payload.details?.image || "",
                );
                const key = `${hostKey}:${payload.stack}:${payload.service}:${digest}`;
                if (this.notifiedImageDigests.has(key)) {
                    return;
                }
                this.notifiedImageDigests.add(key);
            } else if (payload.event === "selfUpdate" && payload.details?.state === "available") {
                const digest = String(payload.details?.remoteDigest || "latest");
                const key = `${hostKey}:${digest}`;
                if (this.notifiedSelfUpdateDigests.has(key)) {
                    return;
                }
                this.notifiedSelfUpdateDigests.add(key);
            }
        }

        // Clear unhealthy cooldown on recovery so a future unhealthy fires immediately
        if (payload.event === "containerRecovered" && payload.stack && payload.service) {
            this.cooldownMap.delete(
                `${hostKey}:${payload.stack}:${payload.service}:containerUnhealthy`,
            );
        }

        // Cooldown enforcement for noisy repeating container alerts
        if (
            (payload.event === "containerCrash" || payload.event === "containerUnhealthy") &&
            settings.cooldownMinutes > 0 &&
            payload.stack
        ) {
            const cooldownMs = settings.cooldownMinutes * 60_000;
            const cooldownKey = `${hostKey}:${payload.stack}:${payload.service ?? ""}:${payload.event}`;
            const lastSent = this.cooldownMap.get(cooldownKey);
            const nowTs = this.now();
            if (lastSent !== undefined && nowTs - lastSent < cooldownMs) {
                log.debug(
                    "notifications",
                    `Throttled duplicate '${payload.event}' for ${cooldownKey} (cooldown ${settings.cooldownMinutes}m)`,
                );
                return;
            }
            this.cooldownMap.set(cooldownKey, nowTs);
        }

        const activeProviders = [...this.providers.values()].filter((p) => p.isEnabled(settings));
        if (activeProviders.length === 0) {
            return;
        }

        // Prefix host name in title/message when helpful
        const formattedPayload: NotificationPayload = {
            ...payload,
            title: payload.title.includes(payload.host)
                ? payload.title
                : `[${payload.host}] ${payload.title}`,
        };

        const sendOpts: ProviderSendOptions = {
            fetchImpl: this.fetchImpl,
            appVersion: String(this.server.packageJSON?.version ?? "0.0.0"),
        };

        const results = await Promise.allSettled(
            activeProviders.map((provider) => provider.send(formattedPayload, settings, sendOpts)),
        );

        for (let i = 0; i < results.length; i++) {
            const res = results[i];
            const provider = activeProviders[i];
            if (res.status === "rejected") {
                log.error(
                    "notifications",
                    `Provider '${provider.type}' threw while sending '${payload.event}': ${res.reason}`,
                );
            } else if (!res.value.ok) {
                log.warn(
                    "notifications",
                    `Provider '${provider.type}' failed to send '${payload.event}': ${res.value.message}`,
                );
            } else {
                log.debug(
                    "notifications",
                    `Provider '${provider.type}' sent '${payload.event}': ${res.value.message}`,
                );
            }
        }
    }
}
