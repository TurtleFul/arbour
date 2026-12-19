<script lang="ts">
    import { page } from "$app/state";
    import AgentMaintenancePage from "#lib/components/AgentMaintenancePage.svelte";
    const endpoint = $derived(page.params.endpoint ?? "");
</script>

{#key endpoint}
    <AgentMaintenancePage {endpoint} />
{/key}
