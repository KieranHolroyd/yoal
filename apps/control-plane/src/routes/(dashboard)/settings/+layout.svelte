<script lang="ts">
	import { page } from '$app/state';
	import AreaHeader from '../platform/_lib/AreaHeader.svelte';
	import { areaForPath } from './_lib/sections.js';

	/**
	 * Sections are listed in the main sidebar, which swaps to the Settings or the Platform pane
	 * while one is open (see the dashboard layout and `_lib/subnav.ts`). Most Platform sections
	 * still live under `/settings/…`, so the header follows the section's area, not the URL.
	 */
	let { data, children } = $props();

	const area = $derived(areaForPath(page.url.pathname) ?? 'settings');
</script>

<div class="space-y-6 lg:space-y-8">
	<AreaHeader {area} {data} />

	<div class="w-full max-w-5xl min-w-0 space-y-6">
		{@render children()}
	</div>
</div>
