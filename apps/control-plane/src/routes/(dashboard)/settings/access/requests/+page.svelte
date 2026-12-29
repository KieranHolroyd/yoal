<script lang="ts">
	import AccessPage from '../AccessPage.svelte';
	// The load and actions are the Roles page's, re-exported, and so are their types.
	import type { ActionData, PageData } from '../$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<AccessPage {data} {form} view="requests" />
