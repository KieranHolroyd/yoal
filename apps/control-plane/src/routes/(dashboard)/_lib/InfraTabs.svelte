<script lang="ts">
	import PageTabs, { type PageTab } from './PageTabs.svelte';

	/**
	 * The views of the servers, as tabs under one sidebar entry: the servers themselves, what each
	 * has reserved and free and what could move (Capacity, D473), their CPU, memory and disk over
	 * time (Usage history, D518), how well they reach each other (Connections), and what an outage
	 * of each would take down. Each stays its own page and URL.
	 */
	const TABS: PageTab[] = [
		{ label: 'All servers', route: '/(dashboard)/nodes', path: '/nodes' },
		{ label: 'Capacity', route: '/(dashboard)/capacity', path: '/capacity' },
		{ label: 'Usage history', route: '/(dashboard)/resources', path: '/resources' },
		{ label: 'Connections', route: '/(dashboard)/fleet', path: '/fleet' },
		{ label: 'Outage impact', route: '/(dashboard)/topology', path: '/topology' }
	];
</script>

<PageTabs label="Server views" tabs={TABS} />
