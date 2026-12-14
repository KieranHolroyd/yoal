<script lang="ts">
	import type { Snippet } from 'svelte';
	import PageTabs, { type PageTab } from '../../_lib/PageTabs.svelte';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import { section } from '../_lib/sections.js';

	/**
	 * The heading both halves of Environment share (D317). The server environment is one sidebar
	 * entry with two tabs: its values on this page's route, its on/off switches on
	 * `/settings/system`. Each tab keeps its own page, URL and one-line summary.
	 */
	let {
		tab,
		children
	}: {
		tab: 'values' | 'switches';
		/** Extra detail under the summary. */
		children?: Snippet;
	} = $props();

	const TABS: PageTab[] = [
		{ label: 'Values', route: '/(dashboard)/settings/platform', path: '/settings/platform' },
		{ label: 'Switches', route: '/(dashboard)/settings/system', path: '/settings/system' }
	];

	// The registry keeps the Switches summary on its own entry, which is hidden from the sidebar.
	const description = $derived(tab === 'switches' ? section('system').summary : undefined);
</script>

<!-- The tab strip draws the rule under the heading, so the heading's own rule is dropped. -->
<div class="[&>header]:border-b-0 [&>header]:pb-4">
	<SettingsHeader id="platform-settings" {description} {children} />
	<PageTabs label="Environment" tabs={TABS} />
</div>
