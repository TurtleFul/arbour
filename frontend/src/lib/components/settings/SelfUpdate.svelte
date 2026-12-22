<script lang="ts">
    import { onMount } from "svelte";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import { toastStore } from "#lib/stores/toast.svelte";
    import type {
        HostSelfUpdateStatus,
        SelfUpdateMode,
        SelfUpdateSettings,
    } from "../../../../../common/types";

    interface SocketRes {
        ok: boolean;
        msg?: string;
        msgi18n?: boolean;
    }

    let loading = $state(true);
    let saving = $state(false);
    let updating = $state(false);
    let settings = $state<SelfUpdateSettings>({
        enabled: false,
        mode: "scheduled",
        schedule: "0 4 * * *",
    });
    let hosts = $state<HostSelfUpdateStatus[]>([]);

    const rollbackHosts = $derived(
        hosts.filter(
            (h) => h.lastResult?.status === "rolled_back" || h.lastResult?.status === "failed",
        ),
    );

    const anySupported = $derived(hosts.some((h) => h.supported));

    function loadSelfUpdate() {
        loading = true;
        socketStore.getSocket().emit(
            "getSelfUpdateSettings",
            (
                res: SocketRes & {
                    settings?: SelfUpdateSettings;
                    hosts?: HostSelfUpdateStatus[];
                },
            ) => {
                loading = false;
                if (res.ok && res.settings) {
                    settings = {
                        enabled: Boolean(res.settings.enabled),
                        mode: res.settings.mode === "immediate" ? "immediate" : "scheduled",
                        schedule: res.settings.schedule ?? "0 4 * * *",
                    };
                    hosts = Array.isArray(res.hosts) ? res.hosts : [];
                } else if (!res.ok) {
                    toastStore.error(res.msg ?? "Failed to load self-update settings");
                }
            },
        );
    }

    function saveSelfUpdate() {
        saving = true;
        socketStore.getSocket().emit(
            "setSelfUpdateSettings",
            {
                enabled: settings.enabled,
                mode: settings.mode as SelfUpdateMode,
                schedule: settings.schedule,
            },
            (res: SocketRes & { settings?: SelfUpdateSettings }) => {
                saving = false;
                if (res.ok) {
                    if (res.settings) {
                        settings = {
                            enabled: Boolean(res.settings.enabled),
                            mode: res.settings.mode === "immediate" ? "immediate" : "scheduled",
                            schedule: res.settings.schedule ?? "0 4 * * *",
                        };
                    }
                    toastStore.success($t("Saved"));
                } else {
                    toastStore.error(res.msg ?? "Failed to save self-update settings");
                }
            },
        );
    }

    function triggerUpdateNow() {
        updating = true;
        socketStore.getSocket().emit(
            "triggerFleetSelfUpdate",
            (
                res: SocketRes & {
                    outcome?: {
                        mainStatus: string;
                        agents: Array<{ hostName: string; status: string; reason?: string }>;
                    };
                },
            ) => {
                updating = false;
                if (!res.ok) {
                    toastStore.error(res.msg ?? "Self-update failed");
                    return;
                }
                const mainStatus = res.outcome?.mainStatus;
                if (mainStatus === "handed_off") {
                    toastStore.success(
                        "Arbour update started. Reconnecting automatically once healthy…",
                    );
                } else if (mainStatus === "up_to_date") {
                    const updatedAgents = (res.outcome?.agents ?? []).filter(
                        (a) => a.status === "succeeded",
                    ).length;
                    toastStore.success(
                        updatedAgents > 0
                            ? `Updated ${updatedAgents} connected host(s).`
                            : "Arbour is already up to date across all hosts.",
                    );
                    loadSelfUpdate();
                } else {
                    toastStore.error("Self-update is not available on this host.");
                }
            },
        );
    }

    onMount(() => {
        loadSelfUpdate();
    });
</script>

<div class="self-update-card text-start mx-auto mt-4">
    <div class="d-flex align-items-center justify-content-between mb-2">
        <h5 class="mb-0">Arbour Auto-Update</h5>
        <button
            type="button"
            class="btn btn-sm btn-outline-primary"
            disabled={loading || updating || !anySupported}
            onclick={triggerUpdateNow}
        >
            {updating ? "Updating…" : "Update Now"}
        </button>
    </div>

    <p class="text-muted small mb-3">
        Automatically update the main Arbour instance first, verify health within 90s (rolling back
        image &amp; database on failure), then update connected hosts sequentially.
    </p>

    {#if rollbackHosts.length > 0}
        <div class="alert alert-warning small" role="alert">
            {#each rollbackHosts as host (host.hostId)}
                <div>
                    <strong>{host.hostName}:</strong> Last self-update {host.lastResult?.status ===
                    "rolled_back"
                        ? "automatically rolled back"
                        : "failed"}
                    {#if host.lastResult?.reason}
                        — {host.lastResult.reason}
                    {/if}
                </div>
            {/each}
        </div>
    {/if}

    <form
        onsubmit={(e) => {
            e.preventDefault();
            saveSelfUpdate();
        }}
    >
        <div class="form-check form-switch mb-3">
            <input
                id="self-update-enabled"
                class="form-check-input"
                type="checkbox"
                bind:checked={settings.enabled}
                disabled={loading || saving}
            />
            <label class="form-check-label" for="self-update-enabled">
                Enable automatic Arbour self-updates
            </label>
        </div>

        {#if settings.enabled}
            <div class="mb-3">
                <label class="form-label small" for="self-update-mode">Update Mode</label>
                <select
                    id="self-update-mode"
                    class="form-select form-select-sm"
                    bind:value={settings.mode}
                    disabled={loading || saving}
                >
                    <option value="immediate">Immediate (when a new image is detected)</option>
                    <option value="scheduled">Scheduled (cron)</option>
                </select>
            </div>

            {#if settings.mode === "scheduled"}
                <div class="mb-3">
                    <label class="form-label small" for="self-update-schedule">
                        Cron Schedule (5-field)
                    </label>
                    <input
                        id="self-update-schedule"
                        class="form-control form-control-sm"
                        type="text"
                        placeholder="0 4 * * *"
                        bind:value={settings.schedule}
                        disabled={loading || saving}
                    />
                </div>
            {/if}
        {/if}

        <div class="d-flex gap-2">
            <button
                type="submit"
                class="btn btn-sm btn-primary"
                disabled={loading || saving}
                data-testid="save-self-update"
            >
                {saving ? "Saving…" : $t("Save")}
            </button>
            <button
                type="button"
                class="btn btn-sm btn-outline-secondary"
                disabled={loading}
                onclick={loadSelfUpdate}
            >
                Refresh Status
            </button>
        </div>
    </form>

    {#if hosts.length > 0}
        <div class="mt-3 pt-3 border-top">
            <div class="small fw-semibold mb-2">Hosts</div>
            {#each hosts as host (host.hostId)}
                <div class="d-flex align-items-center justify-content-between small py-1">
                    <div>
                        <span class="fw-medium">{host.hostName}</span>
                        {#if host.isLocal}
                            <span class="text-muted"> (Main)</span>
                        {/if}
                        {#if host.version}
                            <span class="text-muted"> · v{host.version}</span>
                        {/if}
                    </div>
                    <div class="text-end">
                        {#if !host.online}
                            <span class="text-muted">Offline</span>
                        {:else if !host.supported}
                            <span class="text-muted" title={host.unsupportedReason}>
                                Unsupported
                            </span>
                        {:else if host.inProgress}
                            <span class="text-info">Updating…</span>
                        {:else if host.updateAvailable}
                            <span class="text-warning">Update available</span>
                        {:else}
                            <span class="text-success">Up to date</span>
                        {/if}
                    </div>
                </div>
            {/each}
        </div>
    {/if}
</div>

<style>
    .self-update-card {
        max-width: 480px;
        padding: 1rem;
        border-radius: var(--arbour-radius);
        background: var(--arbour-bg-body);
        border: 1px solid var(--arbour-border-color);
    }
</style>
