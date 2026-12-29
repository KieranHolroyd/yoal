<script lang="ts" module>
	/**
	 * Route ids a tab strip passes to `resolve()`. `resolve()` is generic over the route-id union and
	 * TypeScript stops inferring past 25 members (see `settings/_lib/sections.ts`), so the strip names
	 * the routes it serves. A tab on any other page passes an already-resolved `href` instead.
	 */
	export type PageTabRoute =
		| '/(dashboard)/nodes'
		| '/(dashboard)/resources'
		| '/(dashboard)/fleet'
		| '/(dashboard)/capacity'
		| '/(dashboard)/topology'
		| '/(dashboard)/activity'
		| '/(dashboard)/runs'
		| '/(dashboard)/audit'
		| '/(dashboard)/deployments'
		| '/(dashboard)/pipelines';

	export type PageTab = {
		label: string;
		/** The URL path the tab is active on; it stays active on every page below it. */
		path: string;
	} & (
		| { /** Route id, resolved here. */ route: PageTabRoute; href?: undefined }
		| { /** Already resolved by the caller. */ href: string; route?: undefined }
	);
</script>

<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	/**
	 * Sibling pages shown as tabs under one sidebar entry (D317). Each tab is its own page and URL,
	 * so these are links, not a tab widget: the browser's back button and a shared link both work.
	 * A strip left with one tab (the viewer may not open the others) is not drawn at all.
	 */
	let {
		label,
		tabs
	}: {
		/** What the tabs are views of, for screen readers ("Infrastructure views"). */
		label: string;
		tabs: readonly PageTab[];
	} = $props();

	/** The deepest matching tab: Service accounts sits below Roles' own path. */
	const current = $derived(
		tabs
			.filter((tab) => under(tab.path, page.url.pathname))
			.sort((a, b) => b.path.length - a.path.length)[0]?.path
	);

	/** `/settings` is a tab (General), but not every settings page is part of it. */
	function under(path: string, pathname: string): boolean {
		return pathname === path || (path !== '/settings' && pathname.startsWith(`${path}/`));
	}

	// Separate returns: a ternary of an href and a `resolve()` call widens past what TypeScript infers.
	function hrefOf(tab: PageTab): string {
		if (tab.href !== undefined) return tab.href;
		return resolve(tab.route);
	}
</script>

{#if tabs.length > 1}
	<nav aria-label={label} class="flex gap-1 overflow-x-auto border-b">
		{#each tabs as tab (tab.path)}
			{@const active = current === tab.path}
			<!-- eslint-disable svelte/no-navigation-without-resolve -- hrefOf() resolves the route id, or the caller already did -->
			<a
				href={hrefOf(tab)}
				aria-current={active ? 'page' : undefined}
				class="-mb-px shrink-0 border-b-2 px-3 py-2 text-sm font-medium transition-colors {active
					? 'border-foreground text-foreground'
					: 'border-transparent text-muted-foreground hover:text-foreground'}"
			>
				{tab.label}
			</a>
			<!-- eslint-enable svelte/no-navigation-without-resolve -->
		{/each}
	</nav>
{/if}
