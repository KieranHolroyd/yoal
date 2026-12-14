<script lang="ts">
	import type { Snippet } from 'svelte';
	import PageTabs, { type PageTab } from '../../_lib/PageTabs.svelte';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import { section } from '../_lib/sections.js';

	/**
	 * The heading both halves of Telemetry & metrics share (D317). What Yoal measures is one sidebar
	 * entry with two tabs: the store that keeps it on this page's route, and what `/metrics` hands
	 * to Prometheus on `/settings/metrics`. Each tab keeps its own page, URL and one-line summary.
	 */
	let {
		tab,
		children
	}: {
		tab: 'store' | 'export';
		/** Extra detail under the summary. */
		children?: Snippet;
	} = $props();

	const TABS: PageTab[] = [
		{
			label: 'Telemetry store',
			route: '/(dashboard)/settings/telemetry',
			path: '/settings/telemetry'
		},
		{ label: 'Metrics export', route: '/(dashboard)/settings/metrics', path: '/settings/metrics' }
	];

	// The registry keeps the Metrics export summary on its own entry, which is hidden from the sidebar.
	const description = $derived(tab === 'export' ? section('metrics').summary : undefined);
</script>

<!-- The tab strip draws the rule under the heading, so the heading's own rule is dropped. -->
<div class="[&>header]:border-b-0 [&>header]:pb-4">
	<SettingsHeader id="telemetry" {description} {children} />
	<PageTabs label="Telemetry and metrics" tabs={TABS} />
</div>
