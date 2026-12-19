<script lang="ts">
    import { page } from "$app/state";
    import ContainerLogPage from "#lib/components/ContainerLogPage.svelte";
    const stackName = $derived(page.params.stackName ?? "");
    const serviceName = $derived(page.params.serviceName ?? "");
</script>

{#key `${stackName}/${serviceName}`}
    <ContainerLogPage {stackName} {serviceName} />
{/key}
