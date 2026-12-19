<script lang="ts">
    import { page } from "$app/state";
    import ContainerTerminalPage from "#lib/components/ContainerTerminalPage.svelte";
    const stackName = $derived(page.params.stackName ?? "");
    const serviceName = $derived(page.params.serviceName ?? "");
    const shell = $derived(page.params.type ?? "");
    const endpoint = $derived(page.params.endpoint ?? "");
</script>

{#key `${stackName}/${serviceName}/${shell}/${endpoint}`}
    <ContainerTerminalPage {stackName} {serviceName} {shell} {endpoint} />
{/key}
