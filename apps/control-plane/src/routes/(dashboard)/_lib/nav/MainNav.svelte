<script lang="ts">
	import { tick } from 'svelte';
	import { resolve } from '$app/paths';
	import PinOffIcon from '@lucide/svelte/icons/pin-off';
	import * as Sidebar from '#lib/components/ui/sidebar/index.js';
	import { GROUP, GROUP_LABEL, ROW } from '#lib/nav/rhythm.js';
	import { mainNavItemActive, type MainNavGroup, type MainNavItem } from './main-nav.js';
	import { usePins, type PinnedRow } from './pins.svelte.js';

	/** A count shown at the end of an entry (firing alerts, unresolved errors). */
	export interface MainNavBadge {
		count: number;
		/** Read by screen readers and shown as the tooltip, e.g. "3 firing alerts". */
		label: string;
		tone?: 'neutral' | 'danger';
	}

	/**
	 * The main navigation: its groups, with the viewer's pins under Overview. Settings and Docs are
	 * not here: the dashboard layout keeps them in the sidebar's footer, where they never scroll.
	 */
	let {
		groups,
		pathname,
		badges = {}
	}: {
		groups: MainNavGroup[];
		pathname: string;
		/** Keyed by `MainNavItem.id`. */
		badges?: Record<string, MainNavBadge | undefined>;
	} = $props();

	/**
	 * Pinned sections and resources (D317), from the dashboard layout's context so the server draws
	 * them on first paint. Absent outside that layout: the navigation then has no Pinned group.
	 */
	const pins = usePins();
	const pinned = $derived(pins?.rows ?? []);
	/** Pins sit directly under Overview, which is the first group whenever it is shown. */
	const underHome = $derived(groups[0]?.id === 'home');

	async function unpin(row: PinnedRow, event: MouseEvent) {
		const item = (event.currentTarget as HTMLElement).closest('li');
		const neighbour = item?.nextElementSibling ?? item?.previousElementSibling;
		const before = item?.closest('[data-sidebar="group"]')?.previousElementSibling;
		pins?.unpin(row);
		// Pressed from the keyboard, the button that held focus is gone with its row: move to the next
		// pin's, or to the entry above the group, so focus is not dropped to the top of the page.
		if (event.detail !== 0) return;
		await tick();
		(
			neighbour?.querySelector<HTMLElement>('[data-sidebar="menu-action"]') ??
			before?.querySelector<HTMLElement>('a')
		)?.focus();
	}
</script>

{#snippet entry(item: MainNavItem)}
	{@const active = mainNavItemActive(item, pathname)}
	{@const badge = badges[item.id]}
	<Sidebar.MenuItem>
		<Sidebar.MenuButton
			isActive={active}
			tooltipContent={item.label}
			size="sm"
			class="{ROW} data-active:[&_svg]:text-brand"
		>
			{#snippet child({ props })}
				<a
					href={resolve(item.href)}
					aria-current={active ? 'page' : undefined}
					data-yoal-target={`nav.${item.path.slice(1)}`}
					{...props}
				>
					<item.icon />
					<span>{item.label}</span>
				</a>
			{/snippet}
		</Sidebar.MenuButton>
		{#if badge && badge.count > 0}
			<Sidebar.MenuBadge
				class={badge.tone === 'danger' ? 'bg-destructive/10 text-destructive' : ''}
				title={badge.label}
			>
				{badge.count}<span class="sr-only"> {badge.label}</span>
			</Sidebar.MenuBadge>
		{/if}
	</Sidebar.MenuItem>
{/snippet}

{#snippet pinnedGroup()}
	{#if pins && pinned.length > 0}
		<Sidebar.Group class={GROUP}>
			<Sidebar.GroupLabel class={GROUP_LABEL}>Pinned</Sidebar.GroupLabel>
			<Sidebar.Menu>
				{#each pinned as row (row.key)}
					{@const active = pins.isActive(row, pathname)}
					<Sidebar.MenuItem>
						<Sidebar.MenuButton
							isActive={active}
							tooltipContent={row.label}
							size="sm"
							class="{ROW} data-active:[&_svg]:text-brand"
						>
							{#snippet child({ props })}
								<!-- eslint-disable svelte/no-navigation-without-resolve -- a section's href is a resolve() path; a resource's was one when pinned and is checked to be a path on this origin -->
								<a href={row.href} aria-current={active ? 'page' : undefined} {...props}>
									<row.icon />
									<span>{row.label}</span>
								</a>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							{/snippet}
						</Sidebar.MenuButton>
						<Sidebar.MenuAction
							type="button"
							showOnHover
							class="text-muted-foreground [&>svg]:size-3.5"
							aria-label="Unpin {row.label}"
							title="Unpin {row.label}"
							onclick={(event: MouseEvent) => unpin(row, event)}
						>
							<PinOffIcon aria-hidden="true" />
						</Sidebar.MenuAction>
					</Sidebar.MenuItem>
				{/each}
			</Sidebar.Menu>
		</Sidebar.Group>
	{/if}
{/snippet}

{#if !underHome}
	{@render pinnedGroup()}
{/if}

{#each groups as group, index (group.id)}
	<Sidebar.Group class={GROUP}>
		{#if group.label}
			<Sidebar.GroupLabel class={GROUP_LABEL}>{group.label}</Sidebar.GroupLabel>
		{/if}
		<Sidebar.Menu>
			{#each group.items as item (item.id)}
				{@render entry(item)}
			{/each}
		</Sidebar.Menu>
	</Sidebar.Group>
	{#if underHome && index === 0}
		{@render pinnedGroup()}
	{/if}
{/each}
