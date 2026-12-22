<script lang="ts">
    import { onMount } from "svelte";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import { toastStore } from "#lib/stores/toast.svelte";
    import Icon from "#lib/components/Icon.svelte";
    import type {
        AutoUpdateMode,
        HostSelfUpdateStatus,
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
    let selectedMode = $state<AutoUpdateMode>("disabled");
    let schedule = $state("0 4 * * *");
    let hosts = $state<HostSelfUpdateStatus[]>([]);

    const rollbackHosts = $derived(
        hosts.filter(
            (h) => h.lastResult?.status === "rolled_back" || h.lastResult?.status === "failed",
        ),
    );

    const anySupported = $derived(hosts.some((h) => h.supported));

    function normalizeCron(raw: string): string {
        const parts = raw.trim().split(/\s+/);
        if (parts.length === 6) {
            return parts.slice(1).join(" ");
        }
        return raw.trim();
    }

    function applySettings(s: SelfUpdateSettings) {
        selectedMode = !s.enabled ? "disabled" : s.mode === "immediate" ? "immediate" : "scheduled";
        schedule = s.schedule ?? "0 4 * * *";
    }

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
                    applySettings(res.settings);
                    hosts = Array.isArray(res.hosts) ? res.hosts : [];
                } else if (!res.ok) {
                    toastStore.error(res.msg ?? "Failed to load self-update settings");
                }
            },
        );
    }

    function saveSelfUpdate() {
        const normalizedSchedule = normalizeCron(schedule);
        if (selectedMode === "scheduled" && !normalizedSchedule) {
            toastStore.error($t("autoUpdateScheduleRequired"));
            return;
        }
        schedule = normalizedSchedule || schedule;

        saving = true;
        const payload: SelfUpdateSettings = {
            enabled: selectedMode !== "disabled",
            mode: selectedMode === "immediate" ? "immediate" : "scheduled",
            schedule: normalizedSchedule || "0 4 * * *",
        };
        socketStore
            .getSocket()
            .emit(
                "setSelfUpdateSettings",
                payload,
                (res: SocketRes & { settings?: SelfUpdateSettings }) => {
                    saving = false;
                    if (res.ok) {
                        if (res.settings) {
                            applySettings(res.settings);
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

<div class="self-update-card shadow-box big-padding text-start mx-auto mt-4">
    <div class="d-flex align-items-center justify-content-between mb-2">
        <h5 class="mb-0">{$t("autoUpdate")}</h5>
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
        Updates the main Arbour instance first, verifies health within 90s (rolling back image &amp;
        database on failure), then updates connected hosts sequentially.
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

    <div>
        <!-- svelte-ignore a11y_label_has_associated_control -->
        <label class="form-label">{$t("autoUpdateMode")}</label>
        <div class="radio-group">
            <label class="form-check form-check-inline">
                <input
                    id="self-update-mode-disabled"
                    class="form-check-input"
                    type="radio"
                    bind:group={selectedMode}
                    value="disabled"
                    disabled={loading || saving}
                />
                <span class="form-check-label">{$t("disabled")}</span>
            </label>
            <label class="form-check form-check-inline">
                <input
                    id="self-update-mode-immediate"
                    class="form-check-input"
                    type="radio"
                    bind:group={selectedMode}
                    value="immediate"
                    disabled={loading || saving}
                />
                <span class="form-check-label">{$t("autoUpdateImmediate")}</span>
            </label>
            <label class="form-check form-check-inline">
                <input
                    id="self-update-mode-scheduled"
                    class="form-check-input"
                    type="radio"
                    bind:group={selectedMode}
                    value="scheduled"
                    disabled={loading || saving}
                />
                <span class="form-check-label">{$t("autoUpdateScheduled")}</span>
            </label>
        </div>
    </div>

    {#if selectedMode === "scheduled"}
        <div class="mt-3">
            <label class="form-label" for="self-update-schedule">{$t("autoUpdateSchedule")}</label>
            <input
                id="self-update-schedule"
                class="form-control monospace"
                bind:value={schedule}
                placeholder="0 4 * * *"
                disabled={loading || saving}
                onblur={() => (schedule = normalizeCron(schedule))}
            />
            <div class="form-text">{$t("autoUpdateCronHint")}</div>
        </div>
    {/if}

    {#if selectedMode === "immediate"}
        <div class="form-text mt-2">{$t("autoUpdateImmediateHint")}</div>
    {/if}

    <div class="d-flex gap-2 mt-3">
        <button
            type="button"
            class="btn btn-primary btn-sm"
            disabled={loading || saving}
            onclick={saveSelfUpdate}
            data-testid="save-self-update"
        >
            <Icon name="floppy-disk" />
            {saving ? "Saving…" : $t("saveSettings")}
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
    }

    .radio-group {
        display: flex;
        flex-wrap: wrap;
        gap: 0.75rem;
        margin-top: 0.25rem;
    }
</style>
