<script lang="ts">
    import { onMount } from "svelte";
    import { page } from "$app/state";
    import { socketStore } from "#lib/stores/socket.svelte";
    import type { ApiScope, ScopeMetadata } from "../../../../../common/api-scopes";

    interface ConsentInfo {
        clientId: string;
        clientName: string;
        redirectUri: string;
        redirectHost: string;
        allowedScopes: ScopeMetadata[];
        blockedScopes: string[];
    }

    let loading = $state(true);
    let submitting = $state(false);
    let errorMsg = $state("");
    let info = $state<ConsentInfo | null>(null);
    let selectedScopes = $state<ApiScope[]>([]);

    const clientId = $derived(page.url.searchParams.get("client_id") ?? "");
    const redirectUri = $derived(page.url.searchParams.get("redirect_uri") ?? "");
    const codeChallenge = $derived(page.url.searchParams.get("code_challenge") ?? "");
    const scopeParam = $derived(page.url.searchParams.get("scope") ?? "");
    const stateParam = $derived(page.url.searchParams.get("state") ?? "");

    function toggleScope(scope: ApiScope) {
        if (selectedScopes.includes(scope)) {
            selectedScopes = selectedScopes.filter((s) => s !== scope);
        } else {
            selectedScopes = [...selectedScopes, scope];
        }
    }

    async function loadConsentInfo() {
        loading = true;
        errorMsg = "";
        try {
            const qs = new URLSearchParams({
                client_id: clientId,
                redirect_uri: redirectUri,
                scope: scopeParam,
            });
            const res = await fetch(`/oauth/consent-info?${qs.toString()}`);
            const data = await res.json();
            if (!res.ok || !data.ok) {
                errorMsg =
                    data.error_description ||
                    data.error?.message ||
                    "Invalid authorization request.";
                return;
            }
            info = data as ConsentInfo;
            selectedScopes = info.allowedScopes.map((s) => s.scope);
        } catch (e) {
            errorMsg = e instanceof Error ? e.message : "Failed to load authorization request.";
        } finally {
            loading = false;
        }
    }

    async function submitDecision(approve: boolean) {
        submitting = true;
        errorMsg = "";
        try {
            const token = socketStore.storage().token;
            const headers: Record<string, string> = {
                "content-type": "application/json",
            };
            if (token && token !== "autoLogin") {
                headers.authorization = `Bearer ${token}`;
            }

            const res = await fetch("/oauth/authorize/decision", {
                method: "POST",
                headers,
                body: JSON.stringify({
                    approve,
                    client_id: clientId,
                    redirect_uri: redirectUri,
                    code_challenge: codeChallenge,
                    state: stateParam,
                    scopes: selectedScopes,
                }),
            });
            const data = await res.json();
            if (!res.ok || !data.ok || !data.redirectUrl) {
                errorMsg = data.error_description || data.error?.message || "Authorization failed.";
                submitting = false;
                return;
            }
            window.location.href = data.redirectUrl;
        } catch (e) {
            errorMsg = e instanceof Error ? e.message : "Authorization failed.";
            submitting = false;
        }
    }

    onMount(() => {
        loadConsentInfo();
    });
</script>

<div class="consent-wrap">
    <div class="shadow-box consent-card">
        <h3 class="mb-2">Authorize Application</h3>

        {#if loading}
            <p class="text-muted mb-0">Loading authorization request…</p>
        {:else if errorMsg}
            <div class="alert alert-danger mb-0" role="alert">{errorMsg}</div>
        {:else if info}
            <p class="text-muted mb-3">
                <strong>{info.clientName}</strong> is requesting access to your Arbour instance.
                After approval you will be redirected to <code>{info.redirectHost}</code>.
            </p>

            {#if info.blockedScopes.length > 0}
                <div class="alert alert-secondary py-2 px-3 small mb-3">
                    Some requested scopes are disabled in Arbour Settings and cannot be granted:
                    <code>{info.blockedScopes.join(", ")}</code>
                </div>
            {/if}

            {#if info.allowedScopes.length === 0}
                <div class="alert alert-warning">
                    None of the requested scopes are permitted by your Arbour Settings.
                </div>
            {:else}
                <div class="scope-list mb-4">
                    {#each info.allowedScopes as meta (meta.scope)}
                        <label class="scope-item">
                            <input
                                type="checkbox"
                                class="form-check-input mt-1"
                                checked={selectedScopes.includes(meta.scope)}
                                onchange={() => toggleScope(meta.scope)}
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
            {/if}

            <div class="d-flex justify-content-end gap-2">
                <button
                    type="button"
                    class="btn btn-outline-secondary"
                    disabled={submitting}
                    onclick={() => submitDecision(false)}
                >
                    Deny
                </button>
                <button
                    type="button"
                    class="btn btn-primary"
                    disabled={submitting || selectedScopes.length === 0}
                    onclick={() => submitDecision(true)}
                >
                    {submitting ? "Authorizing…" : "Approve"}
                </button>
            </div>
        {/if}
    </div>
</div>

<style>
    .consent-wrap {
        max-width: 560px;
        margin: 2rem auto;
    }

    .consent-card {
        padding: 24px;
    }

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
</style>
