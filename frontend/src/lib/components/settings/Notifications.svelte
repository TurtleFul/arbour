<script lang="ts">
    import { onMount } from "svelte";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import { toastStore } from "#lib/stores/toast.svelte";
    import type { SocketRes } from "#lib/types";
    import Icon from "#lib/components/Icon.svelte";
    import {
        DEFAULT_NOTIFICATION_EVENTS,
        type NotificationEventKey,
        type NotificationEventToggles,
        type NotificationProviderType,
        type NotificationSettingsPublic,
        type NotificationSettingsUpdate,
        type NtfyAuthType,
        type NtfyPriority,
        type TestNotificationResult,
        type WebhookHeader,
    } from "../../../../../common/notifications";

    let loading = $state(true);
    let saving = $state(false);
    let testingProvider = $state<NotificationProviderType | null>(null);
    let testFeedback = $state<
        Partial<Record<NotificationProviderType, { ok: boolean; message: string }>>
    >({});

    // Core form state
    let enabled = $state(false);
    let cooldownMinutes = $state(5);
    let events = $state<NotificationEventToggles>({ ...DEFAULT_NOTIFICATION_EVENTS });

    // ntfy state
    let ntfyEnabled = $state(false);
    let ntfyServerUrl = $state("https://ntfy.sh");
    let ntfyTopic = $state("");
    let ntfyAuthType = $state<NtfyAuthType>("none");
    let ntfyToken = $state("");
    let ntfyHasToken = $state(false);
    let ntfyClearToken = $state(false);
    let ntfyUsername = $state("");
    let ntfyPassword = $state("");
    let ntfyHasPassword = $state(false);
    let ntfyClearPassword = $state(false);
    let ntfyPriority = $state<NtfyPriority>("auto");
    let ntfyClickBaseUrl = $state("");

    // Webhook state
    let webhookEnabled = $state(false);
    let webhookUrl = $state("");
    let webhookAuthHeader = $state("");
    let webhookHasAuthHeader = $state(false);
    let webhookClearAuthHeader = $state(false);
    let webhookSigningSecret = $state("");
    let webhookHasSigningSecret = $state(false);
    let webhookClearSigningSecret = $state(false);
    let webhookCustomHeaders = $state<WebhookHeader[]>([]);

    const eventItems: { key: NotificationEventKey; labelKey: string; descKey: string }[] = [
        {
            key: "containerCrash",
            labelKey: "notificationEventContainerCrash",
            descKey: "notificationEventContainerCrashDesc",
        },
        {
            key: "containerUnhealthy",
            labelKey: "notificationEventContainerUnhealthy",
            descKey: "notificationEventContainerUnhealthyDesc",
        },
        {
            key: "containerRecovered",
            labelKey: "notificationEventContainerRecovered",
            descKey: "notificationEventContainerRecoveredDesc",
        },
        {
            key: "stackUpDown",
            labelKey: "notificationEventStackUpDown",
            descKey: "notificationEventStackUpDownDesc",
        },
        {
            key: "imageUpdateAvailable",
            labelKey: "notificationEventImageUpdateAvailable",
            descKey: "notificationEventImageUpdateAvailableDesc",
        },
        {
            key: "updateSucceeded",
            labelKey: "notificationEventUpdateSucceeded",
            descKey: "notificationEventUpdateSucceededDesc",
        },
        {
            key: "updateFailed",
            labelKey: "notificationEventUpdateFailed",
            descKey: "notificationEventUpdateFailedDesc",
        },
        {
            key: "selfUpdate",
            labelKey: "notificationEventSelfUpdate",
            descKey: "notificationEventSelfUpdateDesc",
        },
        {
            key: "hostStatus",
            labelKey: "notificationEventHostStatus",
            descKey: "notificationEventHostStatusDesc",
        },
    ];

    function formatResMsg(res: SocketRes, fallback: string): string {
        if (typeof res.msg === "string") {
            return res.msgi18n ? $t(res.msg) : res.msg;
        }
        return fallback;
    }

    function applyPublicSettings(s: NotificationSettingsPublic) {
        enabled = Boolean(s.enabled);
        cooldownMinutes = typeof s.cooldownMinutes === "number" ? s.cooldownMinutes : 5;
        events = { ...DEFAULT_NOTIFICATION_EVENTS, ...s.events };

        ntfyEnabled = Boolean(s.ntfy.enabled);
        ntfyServerUrl = s.ntfy.serverUrl || "https://ntfy.sh";
        ntfyTopic = s.ntfy.topic || "";
        ntfyAuthType = s.ntfy.authType || "none";
        ntfyHasToken = Boolean(s.ntfy.hasToken);
        ntfyToken = "";
        ntfyClearToken = false;
        ntfyUsername = s.ntfy.username || "";
        ntfyHasPassword = Boolean(s.ntfy.hasPassword);
        ntfyPassword = "";
        ntfyClearPassword = false;
        ntfyPriority = s.ntfy.priority || "auto";
        ntfyClickBaseUrl = s.ntfy.clickBaseUrl || "";

        webhookEnabled = Boolean(s.webhook.enabled);
        webhookUrl = s.webhook.url || "";
        webhookHasAuthHeader = Boolean(s.webhook.hasAuthHeader);
        webhookAuthHeader = "";
        webhookClearAuthHeader = false;
        webhookHasSigningSecret = Boolean(s.webhook.hasSigningSecret);
        webhookSigningSecret = "";
        webhookClearSigningSecret = false;
        webhookCustomHeaders = Array.isArray(s.webhook.customHeaders)
            ? s.webhook.customHeaders.map((h) => ({ name: h.name, value: h.value }))
            : [];
    }

    function buildUpdatePayload(): NotificationSettingsUpdate {
        const ntfyUpdate: NotificationSettingsUpdate["ntfy"] = {
            enabled: ntfyEnabled,
            serverUrl: ntfyServerUrl.trim(),
            topic: ntfyTopic.trim(),
            authType: ntfyAuthType,
            username: ntfyUsername.trim(),
            priority: ntfyPriority,
            clickBaseUrl: ntfyClickBaseUrl.trim(),
        };
        if (ntfyClearToken) {
            ntfyUpdate.token = "";
        } else if (ntfyToken.trim()) {
            ntfyUpdate.token = ntfyToken.trim();
        }
        if (ntfyClearPassword) {
            ntfyUpdate.password = "";
        } else if (ntfyPassword) {
            ntfyUpdate.password = ntfyPassword;
        }

        const webhookUpdate: NotificationSettingsUpdate["webhook"] = {
            enabled: webhookEnabled,
            url: webhookUrl.trim(),
            customHeaders: webhookCustomHeaders
                .filter((h) => h.name.trim() !== "")
                .map((h) => ({ name: h.name.trim(), value: h.value })),
        };
        if (webhookClearAuthHeader) {
            webhookUpdate.authHeader = "";
        } else if (webhookAuthHeader.trim()) {
            webhookUpdate.authHeader = webhookAuthHeader.trim();
        }
        if (webhookClearSigningSecret) {
            webhookUpdate.signingSecret = "";
        } else if (webhookSigningSecret) {
            webhookUpdate.signingSecret = webhookSigningSecret;
        }

        return {
            enabled,
            cooldownMinutes: Number.isFinite(Number(cooldownMinutes))
                ? Math.max(0, Math.min(1440, Math.floor(Number(cooldownMinutes))))
                : 5,
            events: { ...events },
            ntfy: ntfyUpdate,
            webhook: webhookUpdate,
        };
    }

    function loadSettings() {
        loading = true;
        socketStore
            .getSocket()
            .emit(
                "getNotificationSettings",
                (res: SocketRes & { settings?: NotificationSettingsPublic }) => {
                    loading = false;
                    if (res.ok && res.settings) {
                        applyPublicSettings(res.settings);
                    } else if (!res.ok) {
                        toastStore.error(formatResMsg(res, "Failed to load notification settings"));
                    }
                },
            );
    }

    function saveSettings() {
        saving = true;
        const payload = buildUpdatePayload();
        socketStore
            .getSocket()
            .emit(
                "setNotificationSettings",
                payload,
                (res: SocketRes & { settings?: NotificationSettingsPublic }) => {
                    saving = false;
                    if (res.ok) {
                        toastStore.success(formatResMsg(res, $t("Saved")));
                        if (res.settings) {
                            applyPublicSettings(res.settings);
                        }
                    } else {
                        toastStore.error(formatResMsg(res, "Failed to save notification settings"));
                    }
                },
            );
    }

    function sendTest(provider: NotificationProviderType) {
        testingProvider = provider;
        testFeedback = { ...testFeedback, [provider]: undefined };
        const draft = buildUpdatePayload();
        socketStore
            .getSocket()
            .emit(
                "testNotification",
                provider,
                draft,
                (res: SocketRes & { result?: TestNotificationResult }) => {
                    testingProvider = null;
                    const msg =
                        res.result?.message ||
                        formatResMsg(
                            res,
                            res.ok ? "Test notification sent" : "Test notification failed",
                        );
                    testFeedback = {
                        ...testFeedback,
                        [provider]: { ok: Boolean(res.ok), message: msg },
                    };
                    if (res.ok) {
                        toastStore.success(msg);
                    } else {
                        toastStore.error(msg);
                    }
                },
            );
    }

    function addCustomHeader() {
        webhookCustomHeaders = [...webhookCustomHeaders, { name: "", value: "" }];
    }

    function removeCustomHeader(index: number) {
        webhookCustomHeaders = webhookCustomHeaders.filter((_, i) => i !== index);
    }

    function autoGetClickBaseUrl() {
        ntfyClickBaseUrl = location.origin;
    }

    onMount(() => {
        loadSettings();
    });
</script>

<div class="my-4">
    {#if loading}
        <p class="text-muted">{$t("fetchingData")}</p>
    {:else}
        <form
            autocomplete="off"
            onsubmit={(e) => {
                e.preventDefault();
                saveSettings();
            }}
        >
            <!-- Master Enable Toggle -->
            <div class="mb-4">
                <div class="form-check form-switch">
                    <input
                        id="notificationsEnabled"
                        class="form-check-input"
                        type="checkbox"
                        bind:checked={enabled}
                    />
                    <label for="notificationsEnabled" class="form-check-label fw-semibold">
                        {$t("enableNotifications")}
                    </label>
                </div>
                <div class="form-text">{$t("enableNotificationsHint")}</div>
            </div>

            <!-- ntfy Provider -->
            <div class="provider-card mb-4">
                <div class="d-flex justify-content-between align-items-center mb-3">
                    <div class="form-check form-switch mb-0">
                        <input
                            id="ntfyEnabled"
                            class="form-check-input"
                            type="checkbox"
                            bind:checked={ntfyEnabled}
                        />
                        <label for="ntfyEnabled" class="form-check-label fw-semibold">
                            {$t("notificationEnableNtfy")}
                        </label>
                    </div>
                    <button
                        type="button"
                        class="btn btn-sm btn-outline-primary"
                        disabled={testingProvider !== null ||
                            !ntfyServerUrl.trim() ||
                            !ntfyTopic.trim()}
                        onclick={() => sendTest("ntfy")}
                    >
                        <Icon name="paper-plane" />
                        {testingProvider === "ntfy" ? "..." : $t("notificationSendTest")}
                    </button>
                </div>

                {#if testFeedback.ntfy}
                    <div
                        class={[
                            "alert py-2 px-3 small mb-3",
                            testFeedback.ntfy.ok ? "alert-success" : "alert-danger",
                        ]}
                        role="status"
                    >
                        {testFeedback.ntfy.message}
                    </div>
                {/if}

                <div class="row g-3">
                    <div class="col-md-7">
                        <label for="ntfyServerUrl" class="form-label">
                            {$t("notificationNtfyServerUrl")}
                        </label>
                        <input
                            id="ntfyServerUrl"
                            type="url"
                            class="form-control"
                            bind:value={ntfyServerUrl}
                            placeholder="https://ntfy.sh"
                            required={ntfyEnabled}
                        />
                    </div>
                    <div class="col-md-5">
                        <label for="ntfyTopic" class="form-label">
                            {$t("notificationNtfyTopic")}
                        </label>
                        <input
                            id="ntfyTopic"
                            type="text"
                            class="form-control"
                            bind:value={ntfyTopic}
                            placeholder="arbour-alerts"
                            required={ntfyEnabled}
                        />
                    </div>
                </div>

                <div class="row g-3 mt-1">
                    <div class="col-md-6">
                        <label for="ntfyAuthType" class="form-label">
                            {$t("notificationNtfyAuthType")}
                        </label>
                        <select id="ntfyAuthType" class="form-select" bind:value={ntfyAuthType}>
                            <option value="none">{$t("notificationNtfyAuthNone")}</option>
                            <option value="token">{$t("notificationNtfyAuthToken")}</option>
                            <option value="basic">{$t("notificationNtfyAuthBasic")}</option>
                        </select>
                    </div>
                    <div class="col-md-6">
                        <label for="ntfyPriority" class="form-label">
                            {$t("notificationNtfyPriority")}
                        </label>
                        <select id="ntfyPriority" class="form-select" bind:value={ntfyPriority}>
                            <option value="auto">{$t("notificationNtfyPriorityAuto")}</option>
                            <option value="min">Min (1)</option>
                            <option value="low">Low (2)</option>
                            <option value="default">Default (3)</option>
                            <option value="high">High (4)</option>
                            <option value="urgent">Urgent (5)</option>
                        </select>
                    </div>
                </div>

                {#if ntfyAuthType === "token"}
                    <div class="mt-3">
                        <label for="ntfyToken" class="form-label">
                            {$t("notificationNtfyToken")}
                        </label>
                        <div class="input-group">
                            <input
                                id="ntfyToken"
                                type="password"
                                class="form-control"
                                bind:value={ntfyToken}
                                oninput={() => (ntfyClearToken = false)}
                                placeholder={ntfyHasToken && !ntfyClearToken
                                    ? "••••••••"
                                    : "tk_..."}
                            />
                            {#if ntfyHasToken && !ntfyClearToken}
                                <button
                                    type="button"
                                    class="btn btn-outline-secondary"
                                    onclick={() => {
                                        ntfyClearToken = true;
                                        ntfyToken = "";
                                    }}
                                >
                                    {$t("notificationClearSecret")}
                                </button>
                            {/if}
                        </div>
                        {#if ntfyHasToken && !ntfyClearToken}
                            <div class="form-text">{$t("notificationSecretConfigured")}</div>
                        {/if}
                    </div>
                {:else if ntfyAuthType === "basic"}
                    <div class="row g-3 mt-1">
                        <div class="col-md-6">
                            <label for="ntfyUsername" class="form-label">{$t("Username")}</label>
                            <input
                                id="ntfyUsername"
                                type="text"
                                class="form-control"
                                bind:value={ntfyUsername}
                            />
                        </div>
                        <div class="col-md-6">
                            <label for="ntfyPassword" class="form-label">{$t("Password")}</label>
                            <div class="input-group">
                                <input
                                    id="ntfyPassword"
                                    type="password"
                                    class="form-control"
                                    bind:value={ntfyPassword}
                                    oninput={() => (ntfyClearPassword = false)}
                                    placeholder={ntfyHasPassword && !ntfyClearPassword
                                        ? "••••••••"
                                        : ""}
                                />
                                {#if ntfyHasPassword && !ntfyClearPassword}
                                    <button
                                        type="button"
                                        class="btn btn-outline-secondary"
                                        onclick={() => {
                                            ntfyClearPassword = true;
                                            ntfyPassword = "";
                                        }}
                                    >
                                        {$t("notificationClearSecret")}
                                    </button>
                                {/if}
                            </div>
                            {#if ntfyHasPassword && !ntfyClearPassword}
                                <div class="form-text">{$t("notificationSecretConfigured")}</div>
                            {/if}
                        </div>
                    </div>
                {/if}

                <div class="mt-3">
                    <label for="ntfyClickBaseUrl" class="form-label">
                        {$t("notificationNtfyClickBaseUrl")}
                    </label>
                    <div class="input-group">
                        <input
                            id="ntfyClickBaseUrl"
                            type="url"
                            class="form-control"
                            bind:value={ntfyClickBaseUrl}
                            placeholder="https://arbour.example.com"
                        />
                        <button
                            type="button"
                            class="btn btn-outline-primary"
                            onclick={autoGetClickBaseUrl}
                        >
                            {$t("autoGet")}
                        </button>
                    </div>
                    <div class="form-text">{$t("notificationNtfyClickBaseUrlHint")}</div>
                </div>
            </div>

            <!-- Generic Webhook Provider -->
            <div class="provider-card mb-4">
                <div class="d-flex justify-content-between align-items-center mb-3">
                    <div class="form-check form-switch mb-0">
                        <input
                            id="webhookEnabled"
                            class="form-check-input"
                            type="checkbox"
                            bind:checked={webhookEnabled}
                        />
                        <label for="webhookEnabled" class="form-check-label fw-semibold">
                            {$t("notificationEnableWebhook")}
                        </label>
                    </div>
                    <button
                        type="button"
                        class="btn btn-sm btn-outline-primary"
                        disabled={testingProvider !== null || !webhookUrl.trim()}
                        onclick={() => sendTest("webhook")}
                    >
                        <Icon name="paper-plane" />
                        {testingProvider === "webhook" ? "..." : $t("notificationSendTest")}
                    </button>
                </div>

                {#if testFeedback.webhook}
                    <div
                        class={[
                            "alert py-2 px-3 small mb-3",
                            testFeedback.webhook.ok ? "alert-success" : "alert-danger",
                        ]}
                        role="status"
                    >
                        {testFeedback.webhook.message}
                    </div>
                {/if}

                <div class="mb-3">
                    <label for="webhookUrl" class="form-label">
                        {$t("notificationWebhookUrl")}
                    </label>
                    <input
                        id="webhookUrl"
                        type="url"
                        class="form-control"
                        bind:value={webhookUrl}
                        placeholder="https://hooks.example.com/arbour"
                        required={webhookEnabled}
                    />
                </div>

                <div class="mb-3">
                    <label for="webhookAuthHeader" class="form-label">
                        {$t("notificationWebhookAuthHeader")}
                    </label>
                    <div class="input-group">
                        <input
                            id="webhookAuthHeader"
                            type="password"
                            class="form-control"
                            bind:value={webhookAuthHeader}
                            oninput={() => (webhookClearAuthHeader = false)}
                            placeholder={webhookHasAuthHeader && !webhookClearAuthHeader
                                ? "••••••••"
                                : "Bearer ..."}
                        />
                        {#if webhookHasAuthHeader && !webhookClearAuthHeader}
                            <button
                                type="button"
                                class="btn btn-outline-secondary"
                                onclick={() => {
                                    webhookClearAuthHeader = true;
                                    webhookAuthHeader = "";
                                }}
                            >
                                {$t("notificationClearSecret")}
                            </button>
                        {/if}
                    </div>
                    <div class="form-text">
                        {#if webhookHasAuthHeader && !webhookClearAuthHeader}
                            {$t("notificationSecretConfigured")}
                        {:else}
                            {$t("notificationWebhookAuthHeaderHint")}
                        {/if}
                    </div>
                </div>

                <div class="mb-3">
                    <label for="webhookSigningSecret" class="form-label">
                        {$t("notificationWebhookSigningSecret")}
                    </label>
                    <div class="input-group">
                        <input
                            id="webhookSigningSecret"
                            type="password"
                            class="form-control"
                            bind:value={webhookSigningSecret}
                            oninput={() => (webhookClearSigningSecret = false)}
                            placeholder={webhookHasSigningSecret && !webhookClearSigningSecret
                                ? "••••••••"
                                : ""}
                        />
                        {#if webhookHasSigningSecret && !webhookClearSigningSecret}
                            <button
                                type="button"
                                class="btn btn-outline-secondary"
                                onclick={() => {
                                    webhookClearSigningSecret = true;
                                    webhookSigningSecret = "";
                                }}
                            >
                                {$t("notificationClearSecret")}
                            </button>
                        {/if}
                    </div>
                    <div class="form-text">
                        {#if webhookHasSigningSecret && !webhookClearSigningSecret}
                            {$t("notificationSecretConfigured")}
                        {:else}
                            {$t("notificationWebhookSigningSecretHint")}
                        {/if}
                    </div>
                </div>

                <div>
                    <div class="d-flex justify-content-between align-items-center mb-2">
                        <span class="form-label mb-0">
                            {$t("notificationWebhookCustomHeaders")}
                        </span>
                        <button
                            type="button"
                            class="btn btn-sm btn-outline-secondary"
                            onclick={addCustomHeader}
                        >
                            <Icon name="plus" />
                            {$t("notificationAddHeader")}
                        </button>
                    </div>
                    {#each webhookCustomHeaders as header, i (i)}
                        <div class="input-group mb-2">
                            <input
                                type="text"
                                class="form-control"
                                placeholder="Header-Name"
                                aria-label="Header Name"
                                bind:value={header.name}
                            />
                            <input
                                type="text"
                                class="form-control"
                                placeholder="Value"
                                aria-label="Header Value"
                                bind:value={header.value}
                            />
                            <button
                                type="button"
                                class="btn btn-outline-danger"
                                aria-label="Remove header"
                                onclick={() => removeCustomHeader(i)}
                            >
                                <Icon name="times" />
                            </button>
                        </div>
                    {/each}
                </div>
            </div>

            <!-- Event Toggles & Cooldown -->
            <div class="mb-4">
                <h5 class="mb-1">{$t("notificationEvents")}</h5>
                <div class="form-text mb-3">{$t("notificationEventsHint")}</div>

                <div class="event-list">
                    {#each eventItems as item (item.key)}
                        <label class="event-item" for={`event-${item.key}`}>
                            <input
                                id={`event-${item.key}`}
                                class="form-check-input mt-1"
                                type="checkbox"
                                bind:checked={events[item.key]}
                            />
                            <div>
                                <div class="fw-semibold">{$t(item.labelKey)}</div>
                                <div class="small text-muted">{$t(item.descKey)}</div>
                            </div>
                        </label>
                    {/each}
                </div>
            </div>

            <div class="mb-4 cooldown-field">
                <label for="notificationCooldown" class="form-label">
                    {$t("notificationCooldown")}
                </label>
                <input
                    id="notificationCooldown"
                    type="number"
                    min="0"
                    max="1440"
                    class="form-control"
                    bind:value={cooldownMinutes}
                />
                <div class="form-text">{$t("notificationCooldownHint")}</div>
            </div>

            <div>
                <button class="btn btn-primary" type="submit" disabled={saving}>
                    <Icon name="floppy-disk" />
                    {saving ? "..." : $t("Save")}
                </button>
            </div>
        </form>
    {/if}
</div>

<style>
    .provider-card {
        padding: 16px;
        border-radius: var(--arbour-radius);
        border: 1px solid var(--arbour-border);
    }

    .event-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }

    .event-item {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        padding: 12px 14px;
        border-radius: var(--arbour-radius);
        border: 1px solid var(--arbour-border);
        cursor: pointer;
    }

    .event-item :global(.form-check-input) {
        flex-shrink: 0;
    }

    .event-item > div {
        min-width: 0;
    }

    .cooldown-field {
        max-width: 320px;
    }
</style>
