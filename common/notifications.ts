export const NOTIFICATION_EVENT_KEYS = [
    "stackUpDown",
    "containerCrash",
    "containerUnhealthy",
    "containerRecovered",
    "imageUpdateAvailable",
    "updateSucceeded",
    "updateFailed",
    "selfUpdate",
    "hostStatus",
] as const;

export type NotificationEventKey = (typeof NOTIFICATION_EVENT_KEYS)[number];

export type NotificationEventToggles = Record<NotificationEventKey, boolean>;

export type NotificationSeverity = "info" | "success" | "warning" | "error";

export type NotificationProviderType = "ntfy" | "webhook";

export type NtfyAuthType = "none" | "token" | "basic";

export type NtfyPriority = "auto" | "min" | "low" | "default" | "high" | "urgent";

export interface WebhookHeader {
    name: string;
    value: string;
}

export interface NtfySettings {
    enabled: boolean;
    serverUrl: string;
    topic: string;
    authType: NtfyAuthType;
    token: string;
    username: string;
    password: string;
    priority: NtfyPriority;
    clickBaseUrl: string;
}

export interface NtfySettingsPublic {
    enabled: boolean;
    serverUrl: string;
    topic: string;
    authType: NtfyAuthType;
    hasToken: boolean;
    username: string;
    hasPassword: boolean;
    priority: NtfyPriority;
    clickBaseUrl: string;
}

export interface NtfySettingsUpdate {
    enabled?: boolean;
    serverUrl?: string;
    topic?: string;
    authType?: NtfyAuthType;
    /** Omit or pass undefined to keep existing secret; pass "" to clear. */
    token?: string;
    username?: string;
    /** Omit or pass undefined to keep existing secret; pass "" to clear. */
    password?: string;
    priority?: NtfyPriority;
    clickBaseUrl?: string;
}

export interface WebhookSettings {
    enabled: boolean;
    url: string;
    authHeader: string;
    signingSecret: string;
    customHeaders: WebhookHeader[];
}

export interface WebhookSettingsPublic {
    enabled: boolean;
    url: string;
    hasAuthHeader: boolean;
    hasSigningSecret: boolean;
    customHeaders: WebhookHeader[];
}

export interface WebhookSettingsUpdate {
    enabled?: boolean;
    url?: string;
    /** Omit or pass undefined to keep existing secret; pass "" to clear. */
    authHeader?: string;
    /** Omit or pass undefined to keep existing secret; pass "" to clear. */
    signingSecret?: string;
    customHeaders?: WebhookHeader[];
}

export interface NotificationSettings {
    enabled: boolean;
    cooldownMinutes: number;
    events: NotificationEventToggles;
    ntfy: NtfySettings;
    webhook: WebhookSettings;
}

export interface NotificationSettingsPublic {
    enabled: boolean;
    cooldownMinutes: number;
    events: NotificationEventToggles;
    ntfy: NtfySettingsPublic;
    webhook: WebhookSettingsPublic;
}

export interface NotificationSettingsUpdate {
    enabled?: boolean;
    cooldownMinutes?: number;
    events?: Partial<NotificationEventToggles>;
    ntfy?: NtfySettingsUpdate;
    webhook?: WebhookSettingsUpdate;
}

export interface StackNotificationSettings {
    muted: boolean;
}

export interface NotificationPayload {
    event: NotificationEventKey | "test";
    severity: NotificationSeverity;
    title: string;
    message: string;
    host: string;
    hostEndpoint?: string;
    stack?: string;
    service?: string;
    container?: string;
    trigger?: string;
    details?: Record<string, unknown>;
    timestamp: string;
    /** Set by remote agents so hub can honor per-stack mute without an extra round-trip. */
    stackMuted?: boolean;
}

export interface TestNotificationResult {
    ok: boolean;
    provider: NotificationProviderType;
    statusCode?: number;
    message: string;
}

export const DEFAULT_NOTIFICATION_EVENTS: NotificationEventToggles = {
    stackUpDown: false,
    containerCrash: true,
    containerUnhealthy: true,
    containerRecovered: true,
    imageUpdateAvailable: true,
    updateSucceeded: true,
    updateFailed: true,
    selfUpdate: true,
    hostStatus: true,
};

export function createDefaultNotificationSettings(): NotificationSettings {
    return {
        enabled: false,
        cooldownMinutes: 5,
        events: { ...DEFAULT_NOTIFICATION_EVENTS },
        ntfy: {
            enabled: false,
            serverUrl: "https://ntfy.sh",
            topic: "",
            authType: "none",
            token: "",
            username: "",
            password: "",
            priority: "auto",
            clickBaseUrl: "",
        },
        webhook: {
            enabled: false,
            url: "",
            authHeader: "",
            signingSecret: "",
            customHeaders: [],
        },
    };
}

export function toPublicNotificationSettings(
    settings: NotificationSettings,
): NotificationSettingsPublic {
    return {
        enabled: settings.enabled,
        cooldownMinutes: settings.cooldownMinutes,
        events: { ...settings.events },
        ntfy: {
            enabled: settings.ntfy.enabled,
            serverUrl: settings.ntfy.serverUrl,
            topic: settings.ntfy.topic,
            authType: settings.ntfy.authType,
            hasToken: settings.ntfy.token.length > 0,
            username: settings.ntfy.username,
            hasPassword: settings.ntfy.password.length > 0,
            priority: settings.ntfy.priority,
            clickBaseUrl: settings.ntfy.clickBaseUrl,
        },
        webhook: {
            enabled: settings.webhook.enabled,
            url: settings.webhook.url,
            hasAuthHeader: settings.webhook.authHeader.length > 0,
            hasSigningSecret: settings.webhook.signingSecret.length > 0,
            customHeaders: settings.webhook.customHeaders.map((h) => ({ ...h })),
        },
    };
}
