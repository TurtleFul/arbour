<script lang="ts">
    import { onDestroy } from "svelte";
    import { t } from "svelte-i18n";
    import Terminal from "./Terminal.svelte";
    import Icon from "./Icon.svelte";
    import { PROGRESS_TERMINAL_ROWS } from "../../../../common/util-common";

    const {
        name,
        endpoint,
        rows = PROGRESS_TERMINAL_ROWS,
        autoHideTimeout = 4000,
    }: {
        name: string;
        endpoint: string;
        rows?: number;
        autoHideTimeout?: number;
    } = $props();

    type DrawerStatus = "running" | "success" | "error";

    interface TerminalInstance {
        clearTerminal: () => void;
        resetTerminal: () => void;
        bind: (ep?: string, n?: string) => void;
        rebind: () => void;
        updateTerminalSize: () => void;
    }

    let initialized = $state(false);
    let visible = $state(false);
    let minimized = $state(false);
    let status = $state<DrawerStatus>("running");
    let actionLabel = $state("");
    let hovered = false;
    let terminalRef = $state<TerminalInstance | undefined>(undefined);
    let hideTimer: ReturnType<typeof setTimeout> | undefined;

    export function show(label?: string) {
        clearTimeout(hideTimer);
        actionLabel = label ?? "";
        status = "running";
        minimized = false;
        initialized = true;
        terminalRef?.resetTerminal();
        visible = true;
        requestAnimationFrame(() => terminalRef?.updateTerminalSize());
    }

    export function hideWithTimeout(ok = true) {
        clearTimeout(hideTimer);
        status = ok ? "success" : "error";

        if (!ok) {
            // Never auto-dismiss on failure — pop open if minimized so the error is visible
            minimized = false;
            requestAnimationFrame(() => terminalRef?.updateTerminalSize());
            return;
        }

        scheduleAutoHide();
    }

    function scheduleAutoHide() {
        clearTimeout(hideTimer);
        if (status === "success" && autoHideTimeout > 0 && !hovered) {
            hideTimer = setTimeout(() => {
                visible = false;
                minimized = false;
            }, autoHideTimeout);
        }
    }

    function dismiss() {
        clearTimeout(hideTimer);
        visible = false;
        minimized = false;
    }

    function toggleMinimize() {
        minimized = !minimized;
        if (!minimized) {
            requestAnimationFrame(() =>
                requestAnimationFrame(() => terminalRef?.updateTerminalSize()),
            );
        }
    }

    function onMouseEnter() {
        hovered = true;
        clearTimeout(hideTimer);
    }

    function onMouseLeave() {
        hovered = false;
        scheduleAutoHide();
    }

    onDestroy(() => {
        clearTimeout(hideTimer);
    });
</script>

<div
    class={[
        "activity-drawer",
        {
            "drawer-hidden": !visible,
            minimized,
            "status-running": status === "running",
            "status-success": status === "success",
            "status-error": status === "error",
        },
    ]}
    role="region"
    aria-label={actionLabel || $t("terminal")}
    aria-hidden={!visible}
    inert={!visible}
    onmouseenter={onMouseEnter}
    onmouseleave={onMouseLeave}
>
    <div class="drawer-header">
        <button type="button" class="drawer-title-btn" onclick={toggleMinimize}>
            <span class="status-icon">
                {#if status === "running"}
                    <Icon name="spinner" spin={true} />
                {:else if status === "success"}
                    <Icon name="check-circle" />
                {:else}
                    <Icon name="exclamation-circle" />
                {/if}
            </span>
            <span class="drawer-title">{actionLabel || $t("terminal")}</span>
        </button>

        <div class="drawer-actions">
            <button
                type="button"
                class="drawer-icon-btn"
                title={minimized ? $t("expand") : $t("minimize")}
                aria-label={minimized ? "Expand output" : "Minimize output"}
                onclick={toggleMinimize}
            >
                <Icon name={minimized ? "chevron-up" : "chevron-down"} />
            </button>
            <button
                type="button"
                class="drawer-icon-btn"
                title={$t("Close")}
                aria-label="Close output"
                onclick={dismiss}
            >
                <Icon name="times" />
            </button>
        </div>
    </div>

    <div class={["drawer-body", { hidden: minimized }]}>
        {#if initialized}
            <Terminal bind:this={terminalRef} {name} {endpoint} {rows} mode="displayOnly" />
        {/if}
    </div>
</div>

<style>
    .activity-drawer {
        position: fixed;
        bottom: 0;
        left: 50%;
        transform: translateX(-50%) translateY(0);
        width: min(1100px, calc(100vw - 1.5rem));
        z-index: 1040;
        background: var(--arbour-bg);
        border: 1px solid var(--arbour-border);
        border-bottom: none;
        border-radius: var(--arbour-radius) var(--arbour-radius) 0 0;
        box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.35);
        overflow: hidden;
        opacity: 1;
        visibility: visible;
        transition:
            transform 0.2s ease,
            opacity 0.2s ease,
            visibility 0.2s ease;
    }

    .activity-drawer.drawer-hidden {
        transform: translateX(-50%) translateY(100%);
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
    }

    .activity-drawer.minimized {
        left: auto;
        right: 1.5rem;
        bottom: 1rem;
        transform: translateY(0);
        width: auto;
        min-width: 220px;
        max-width: 360px;
        border-bottom: 1px solid var(--arbour-border);
        border-radius: var(--arbour-radius-pill);
    }

    .activity-drawer.minimized.drawer-hidden {
        transform: translateY(100%);
    }

    .drawer-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        padding: 0.55rem 0.85rem;
        background: var(--arbour-bg-header);
        color: var(--arbour-text-on-header);
    }

    .drawer-title-btn {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        flex: 1;
        min-width: 0;
        background: none;
        border: none;
        padding: 0;
        color: inherit;
        font: inherit;
        font-size: 0.92rem;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
    }

    .drawer-title {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .status-running .status-icon {
        color: var(--arbour-primary);
    }
    .status-success .status-icon {
        color: var(--arbour-success);
    }
    .status-error .status-icon {
        color: var(--arbour-danger);
    }

    .drawer-actions {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        flex-shrink: 0;
    }

    .drawer-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        border: none;
        border-radius: var(--arbour-radius-sm);
        background: transparent;
        color: inherit;
        cursor: pointer;
        opacity: 0.75;
        transition:
            background 0.12s,
            opacity 0.12s;
    }

    .drawer-icon-btn:hover {
        background: var(--arbour-bg-header-active);
        color: var(--arbour-text-on-header);
        opacity: 1;
    }

    .drawer-body {
        background: var(--arbour-bg-deep);
        height: 260px;
    }

    .drawer-body.hidden {
        display: none;
    }

    @media (max-width: 768px) {
        .activity-drawer {
            width: 100vw;
            border-left: none;
            border-right: none;
            border-radius: var(--arbour-radius) var(--arbour-radius) 0 0;
        }

        .activity-drawer.minimized {
            width: auto;
            right: 0.75rem;
            bottom: 0.75rem;
            border: 1px solid var(--arbour-border);
            border-radius: var(--arbour-radius-pill);
        }
    }
</style>
