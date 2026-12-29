<script lang="ts">
	import AccessPage from './AccessPage.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
</script>

<AccessPage {data} {form} view="roles" />
