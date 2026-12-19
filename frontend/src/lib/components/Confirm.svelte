<script lang="ts">
    import type { Snippet } from "svelte";
    import { t } from "svelte-i18n";
    import { modal } from "#lib/attachments/modal";

    let {
        open = $bindable(false),
        title = "",
        yesText = "",
        noText = "",
        btnStyle = "btn-primary",
        onyes,
        onno,
        children,
    }: {
        open?: boolean;
        title?: string;
        yesText?: string;
        noText?: string;
        btnStyle?: string;
        onyes?: () => void;
        onno?: () => void;
        children?: Snippet;
    } = $props();

    let handledClose = false;

    function yes() {
        handledClose = true;
        open = false;
        onyes?.();
    }

    function no() {
        handledClose = true;
        open = false;
        onno?.();
    }

    function handleNativeClose() {
        open = false;
        if (!handledClose) {
            onno?.();
        }
        handledClose = false;
    }
</script>

<dialog
    {@attach modal(open)}
    onclose={handleNativeClose}
    onclick={(e) => {
        if (e.target === e.currentTarget) {
            no();
        }
    }}
>
    <div class="modal-content">
        <div class="modal-header">
            <h5 class="modal-title">{title || $t("Confirm")}</h5>
            <button class="btn-close" onclick={no} aria-label="Close"></button>
        </div>
        <div class="modal-body">
            {#if children}{@render children()}{/if}
        </div>
        <div class="modal-footer">
            <button class="btn btn-secondary" onclick={no}>
                {noText || $t("No")}
            </button>
            <button class="btn {btnStyle}" onclick={yes}>
                {yesText || $t("Yes")}
            </button>
        </div>
    </div>
</dialog>

<style>
    dialog {
        max-width: 500px;
        width: calc(100% - 2rem);
    }
</style>
