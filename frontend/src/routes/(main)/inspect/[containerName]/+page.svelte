<script lang="ts">
import { page } from "$app/state";
import ContainerInspectPage from "#lib/components/ContainerInspectPage.svelte";
const containerName = $derived(page.params.containerName ?? "");
</script>
<ContainerInspectPage {containerName} />
