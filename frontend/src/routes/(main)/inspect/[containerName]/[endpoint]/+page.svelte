<script lang="ts">
    import { page } from "$app/state";
    import ContainerInspectPage from "#lib/components/ContainerInspectPage.svelte";
    const containerName = $derived(page.params.containerName ?? "");
    const endpoint = $derived(page.params.endpoint ?? "");
</script>

{#key `${containerName}/${endpoint}`}
    <ContainerInspectPage {containerName} {endpoint} />
{/key}
