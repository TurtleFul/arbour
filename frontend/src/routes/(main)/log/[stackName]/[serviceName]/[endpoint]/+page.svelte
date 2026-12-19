<script lang="ts">
    import { page } from "$app/state";
    import ContainerLogPage from "#lib/components/ContainerLogPage.svelte";
    const stackName = $derived(page.params.stackName ?? "");
    const serviceName = $derived(page.params.serviceName ?? "");
    const endpoint = $derived(page.params.endpoint ?? "");
</script>

{#key `${stackName}/${serviceName}/${endpoint}`}
    <ContainerLogPage {stackName} {serviceName} {endpoint} />
{/key}
