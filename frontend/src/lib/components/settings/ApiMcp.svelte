<script lang="ts">
    import { onMount } from "svelte";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import { toastStore } from "#lib/stores/toast.svelte";
    import type { SocketRes } from "#lib/types";
    import {
        API_SCOPES,
        API_SCOPE_METADATA,
        DEFAULT_ALLOWED_SCOPES,
    } from "../../../../../common/api-scopes";
    import type {
        ApiMcpSettings,
        ApiScope,
        OAuthGrantSummary,
    } from "../../../../../common/api-scopes";
    import Confirm from "#lib/components/Confirm.svelte";

    let loading = $state(true);
    let saving = $state(false);
    let revokingId = $state<number | null>(null);
    let savedApiMcpEnabled = $state(false);
    let grantToRevoke = $state<OAuthGrantSummary | null>(null);
    let showRevokeConfirm = $state(false);

    let settings = $state<ApiMcpSettings>({
        apiMcpEnabled: false,
        apiExternalUrl: "",
        apiAllowedScopes: [...DEFAULT_ALLOWED_SCOPES],
    });

    let grants = $state<OAuthGrantSummary[]>([]);
    let copiedKey = $state<string | null>(null);

    const effectiveBaseUrl = $derived(
        settings.apiExternalUrl.trim().replace(/\/+$/, "") ||
            (typeof location !== "undefined" ? location.origin : "http://localhost:5001"),
    );

    const mcpUrl = $derived(`${effectiveBaseUrl}/mcp`);
    const openApiUrl = $derived(`${effectiveBaseUrl}/api/v1/openapi.json`);
    const mcpConfigSnippet = $derived(
        JSON.stringify(
            {
                mcpServers: {
                    arbour: {
                        url: mcpUrl,
                    },
                },
            },
            null,
            2,
        ),
    );

    function formatResMsg(res: SocketRes, fallback: string): string {
        if (typeof res.msg === "string") {
            return res.msgi18n ? $t(res.msg) : res.msg;
        }
        return fallback;
    }

    function loadSettings() {
        loading = true;
        socketStore
            .getSocket()
            .emit(
                "getApiMcpSettings",
                (res: SocketRes & { settings?: ApiMcpSettings; grants?: OAuthGrantSummary[] }) => {
                    loading = false;
                    if (res.ok && res.settings) {
                        settings = {
                            apiMcpEnabled: Boolean(res.settings.apiMcpEnabled),
                            apiExternalUrl: res.settings.apiExternalUrl ?? "",
                            apiAllowedScopes: Array.isArray(res.settings.apiAllowedScopes)
                                ? [...res.settings.apiAllowedScopes]
                                : [...DEFAULT_ALLOWED_SCOPES],
                        };
                        savedApiMcpEnabled = settings.apiMcpEnabled;
                        grants = Array.isArray(res.grants) ? res.grants : [];
                    } else if (!res.ok) {
                        toastStore.error(formatResMsg(res, "Failed to load settings"));
                    }
                },
            );
    }

    function toggleScope(scope: ApiScope) {
        if (settings.apiAllowedScopes.includes(scope)) {
            settings.apiAllowedScopes = settings.apiAllowedScopes.filter((s) => s !== scope);
        } else {
            settings.apiAllowedScopes = [...settings.apiAllowedScopes, scope];
        }
    }

    function autoGetBaseUrl() {
        settings.apiExternalUrl = location.origin;
    }

    function saveSettings() {
        saving = true;
        socketStore
            .getSocket()
            .emit(
                "setApiMcpSettings",
                settings,
                (res: SocketRes & { settings?: ApiMcpSettings }) => {
                    saving = false;
                    if (res.ok) {
                        toastStore.success(formatResMsg(res, $t("Saved")));
                        if (res.settings) {
                            settings = res.settings;
                        }
                        savedApiMcpEnabled = settings.apiMcpEnabled;
                    } else {
                        toastStore.error(formatResMsg(res, "Failed to save settings"));
                    }
                },
            );
    }

    function revokeGrant(grantId: number) {
        revokingId = grantId;
        socketStore
            .getSocket()
            .emit(
                "revokeOAuthGrant",
                grantId,
                (res: SocketRes & { grants?: OAuthGrantSummary[] }) => {
                    revokingId = null;
                    if (res.ok) {
                        toastStore.success(formatResMsg(res, "Grant revoked"));
                        if (Array.isArray(res.grants)) {
                            grants = res.grants;
                        }
                    } else {
                        toastStore.error(formatResMsg(res, "Failed to revoke grant"));
                    }
                },
            );
    }

    function fallbackCopyText(text: string): boolean {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        try {
            return document.execCommand("copy");
        } finally {
            document.body.removeChild(textarea);
        }
    }

    async function copyText(key: string, text: string) {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(text);
            } else if (!fallbackCopyText(text)) {
                throw new Error("Copy failed");
            }
            copiedKey = key;
            setTimeout(() => {
                if (copiedKey === key) {
                    copiedKey = null;
                }
            }, 2000);
        } catch {
            try {
                if (fallbackCopyText(text)) {
                    copiedKey = key;
                    setTimeout(() => {
                        if (copiedKey === key) {
                            copiedKey = null;
                        }
                    }, 2000);
                    return;
                }
            } catch {
                // Fall through to error toast
            }
            toastStore.error("Failed to copy to clipboard");
        }
    }

    function formatDate(ts: number | null): string {
        if (!ts) {
            return "—";
        }
        return new Date(ts).toLocaleString();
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
            <div class="mb-4">
                <div class="form-check form-switch">
                    <input
                        id="apiMcpEnabled"
                        class="form-check-input"
                        type="checkbox"
                        bind:checked={settings.apiMcpEnabled}
                    />
                    <label for="apiMcpEnabled" class="form-check-label fw-semibold">
                        {$t("enableApiMcp")}
                    </label>
                </div>
                <div class="form-text mt-1">
                    {$t("enableApiMcpHint")}
                </div>
            </div>

            {#if savedApiMcpEnabled}
                <div class="alert alert-warning py-2 px-3 small mb-4">
                    {$t("apiMcpSecurityWarning")}
                </div>

                <div class="mb-4">
                    <label for="apiExternalUrl" class="form-label">{$t("apiExternalUrl")}</label>
                    <div class="input-group">
                        <input
                            id="apiExternalUrl"
                            class="form-control"
                            bind:value={settings.apiExternalUrl}
                            placeholder={typeof location !== "undefined"
                                ? location.origin
                                : "https://arbour.example.com"}
                        />
                        <button
                            type="button"
                            class="btn btn-outline-primary"
                            onclick={autoGetBaseUrl}
                        >
                            {$t("autoGet")}
                        </button>
                    </div>
                    <div class="form-text">{$t("apiExternalUrlHint")}</div>
                </div>

                <div class="mb-4">
                    <div class="form-label fw-semibold">{$t("apiAllowedScopes")}</div>
                    <div class="form-text mb-2">{$t("apiAllowedScopesHint")}</div>
                    <div class="scope-list">
                        {#each API_SCOPES as scope (scope)}
                            {@const meta = API_SCOPE_METADATA[scope]}
                            <label class="scope-item">
                                <input
                                    type="checkbox"
                                    class="form-check-input mt-1"
                                    checked={settings.apiAllowedScopes.includes(scope)}
                                    onchange={() => toggleScope(scope)}
                                />
                                <div class="flex-grow-1">
                                    <div class="d-flex align-items-center gap-2 flex-wrap">
                                        <span class="fw-semibold">{meta.label}</span>
                                        <code class="small">{meta.scope}</code>
                                        <span
                                            class="badge"
                                            class:bg-success={meta.risk === "low"}
                                            class:bg-info={meta.risk === "medium"}
                                            class:bg-warning={meta.risk === "high"}
                                            class:bg-danger={meta.risk === "destructive"}
                                            >{meta.risk}</span
                                        >
                                    </div>
                                    <div class="small text-muted mt-1">{meta.description}</div>
                                </div>
                            </label>
                        {/each}
                    </div>
                </div>
            {/if}

            <div class="mb-4">
                <button class="btn btn-primary" type="submit" disabled={saving}>
                    {saving ? "…" : $t("Save")}
                </button>
            </div>
        </form>

        {#if savedApiMcpEnabled}
            <hr class="my-4" />

            <div class="mb-4">
                <h5 class="mb-3">{$t("apiConnectionInfo")}</h5>

                <div class="mb-3">
                    <label for="mcp-endpoint-url" class="form-label small text-muted mb-1"
                        >MCP Server URL (Streamable HTTP + OAuth 2.1)</label
                    >
                    <div class="input-group">
                        <input
                            id="mcp-endpoint-url"
                            class="form-control font-monospace small"
                            value={mcpUrl}
                            readonly
                        />
                        <button
                            type="button"
                            class="btn btn-outline-secondary"
                            onclick={() => copyText("mcp", mcpUrl)}
                        >
                            {copiedKey === "mcp" ? "Copied" : "Copy"}
                        </button>
                    </div>
                </div>

                <div class="mb-3">
                    <label for="openapi-url" class="form-label small text-muted mb-1"
                        >REST API OpenAPI Spec</label
                    >
                    <div class="input-group">
                        <input
                            id="openapi-url"
                            class="form-control font-monospace small"
                            value={openApiUrl}
                            readonly
                        />
                        <button
                            type="button"
                            class="btn btn-outline-secondary"
                            onclick={() => copyText("openapi", openApiUrl)}
                        >
                            {copiedKey === "openapi" ? "Copied" : "Copy"}
                        </button>
                    </div>
                </div>

                <div class="mb-2">
                    <div class="d-flex justify-content-between align-items-center mb-1">
                        <span class="form-label small text-muted mb-0"
                            >MCP Client Config Snippet</span
                        >
                        <button
                            type="button"
                            class="btn btn-sm btn-outline-secondary"
                            onclick={() => copyText("snippet", mcpConfigSnippet)}
                        >
                            {copiedKey === "snippet" ? "Copied" : "Copy"}
                        </button>
                    </div>
                    <pre class="snippet-box mb-0"><code>{mcpConfigSnippet}</code></pre>
                </div>
            </div>

            <hr class="my-4" />

            <div>
                <h5 class="mb-3">{$t("authorizedClients")}</h5>
                {#if grants.length === 0}
                    <p class="text-muted small">{$t("noAuthorizedClients")}</p>
                {:else}
                    <div class="table-responsive">
                        <table class="table table-sm align-middle">
                            <thead>
                                <tr>
                                    <th>Client</th>
                                    <th>Scopes</th>
                                    <th>Last Used</th>
                                    <th></th>
                                </tr>
                            </thead>
                            <tbody>
                                {#each grants as grant (grant.id)}
                                    <tr>
                                        <td>
                                            <div class="fw-semibold">{grant.clientName}</div>
                                            <div class="small text-muted">
                                                Authorized {formatDate(grant.createdAt)}
                                            </div>
                                        </td>
                                        <td>
                                            <div class="d-flex flex-wrap gap-1">
                                                {#each grant.scopes as scope (scope)}
                                                    <span class="badge bg-secondary">{scope}</span>
                                                {/each}
                                            </div>
                                        </td>
                                        <td class="small text-muted"
                                            >{formatDate(grant.lastUsedAt)}</td
                                        >
                                        <td class="text-end">
                                            <button
                                                type="button"
                                                class="btn btn-sm btn-outline-danger"
                                                disabled={revokingId === grant.id}
                                                onclick={() => {
                                                    grantToRevoke = grant;
                                                    showRevokeConfirm = true;
                                                }}
                                            >
                                                {$t("revoke")}
                                            </button>
                                        </td>
                                    </tr>
                                {/each}
                            </tbody>
                        </table>
                    </div>
                {/if}
            </div>
        {/if}
    {/if}

    <Confirm
        bind:open={showRevokeConfirm}
        title={$t("revoke")}
        yesText={$t("revoke")}
        btnStyle="btn-danger"
        onyes={() => {
            if (grantToRevoke) {
                revokeGrant(grantToRevoke.id);
                grantToRevoke = null;
            }
        }}
        onno={() => {
            grantToRevoke = null;
        }}
    >
        <p class="mb-0">
            Revoke API access for <strong>{grantToRevoke?.clientName ?? ""}</strong>? Existing
            tokens will stop working immediately.
        </p>
    </Confirm>
</div>

<style>
    .scope-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }

    .scope-item {
        display: flex;
        align-items: flex-start;
        gap: 12px;
        padding: 12px 14px;
        border-radius: var(--arbour-radius);
        border: 1px solid var(--arbour-border);
        cursor: pointer;
    }

    .scope-item :global(.form-check-input) {
        flex-shrink: 0;
    }

    .scope-item > div {
        min-width: 0;
    }

    .snippet-box {
        padding: 12px 14px;
        border-radius: var(--arbour-radius);
        background: var(--arbour-bg-elevated, rgba(0, 0, 0, 0.2));
        border: 1px solid var(--arbour-border);
        font-size: 0.85rem;
        overflow-x: auto;
    }
</style>
