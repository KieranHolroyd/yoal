<script lang="ts">
	import PageTabs, { type PageTab } from './PageTabs.svelte';

	/** What is live and what built it, as tabs under one sidebar entry (Deployments, D525). */
	const TABS: PageTab[] = [
		{ label: 'Deployments', route: '/(dashboard)/deployments', path: '/deployments' },
		{ label: 'Pipelines', route: '/(dashboard)/pipelines', path: '/pipelines' }
	];
</script>

<PageTabs label="Deployment views" tabs={TABS} />
