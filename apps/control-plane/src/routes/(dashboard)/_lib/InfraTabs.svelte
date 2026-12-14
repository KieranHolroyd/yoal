<script lang="ts">
	import PageTabs, { type PageTab } from './PageTabs.svelte';

	/**
	 * The three views of the machines, as tabs under one sidebar entry (Nodes): the machines
	 * themselves, how full and how well connected they are, and what an outage of each would take
	 * down. Each stays its own page and URL.
	 */
	const TABS: PageTab[] = [
		{ label: 'Machines', route: '/(dashboard)/nodes', path: '/nodes' },
		{ label: 'Capacity & links', route: '/(dashboard)/fleet', path: '/fleet' },
		{ label: 'Topology', route: '/(dashboard)/topology', path: '/topology' }
	];
</script>

<PageTabs label="Infrastructure views" tabs={TABS} />
