<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	/**
	 * The three views of the machines, as tabs under one sidebar entry (Nodes): the machines
	 * themselves, how full and how well connected they are, and what an outage of each would take
	 * down. Each stays its own page and URL.
	 */
	const TABS = [
		{ label: 'Machines', href: '/(dashboard)/nodes', path: '/nodes' },
		{ label: 'Capacity & links', href: '/(dashboard)/fleet', path: '/fleet' },
		{ label: 'Topology', href: '/(dashboard)/topology', path: '/topology' }
	] as const;

	const current = $derived(page.url.pathname);
</script>

<nav aria-label="Infrastructure views" class="flex gap-1 overflow-x-auto border-b">
	{#each TABS as tab (tab.path)}
		{@const active = current === tab.path || current.startsWith(`${tab.path}/`)}
		<a
			href={resolve(tab.href)}
			aria-current={active ? 'page' : undefined}
			class="-mb-px shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors {active
				? 'border-foreground text-foreground'
				: 'border-transparent text-muted-foreground hover:text-foreground'}"
		>
			{tab.label}
		</a>
	{/each}
</nav>
