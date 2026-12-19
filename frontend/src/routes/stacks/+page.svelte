<script lang="ts">
    import { goto } from "$app/navigation";
    import { t } from "svelte-i18n";
    import { socketStore } from "#lib/stores/socket.svelte";
    import StackList from "#lib/components/StackList.svelte";
    import Icon from "#lib/components/Icon.svelte";

    $effect(() => {
        if (!socketStore.isMobile) {
            goto("/");
        }
    });
</script>

<div class="mobile-stack-list">
    <a href="/compose" class="btn btn-primary compose-btn">
        <Icon name="plus" />
        {$t("compose")}
    </a>
    <StackList embedded={false} />
</div>

<style>
    .mobile-stack-list {
        padding: 1rem;
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
    }
    .compose-btn {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        text-decoration: none;
        padding: 0.5rem 1rem;
        background: var(--arbour-primary);
        color: var(--arbour-text-on-primary);
        border: none;
        border-radius: var(--arbour-radius);
        font-size: 0.9rem;
        font-weight: 500;
        cursor: pointer;
        align-self: flex-start;
    }
</style>
