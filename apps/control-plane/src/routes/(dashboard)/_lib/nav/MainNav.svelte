<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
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

	/**
	 * Collapsible groups ("More", D360) the viewer opened, kept in this browser. Closed by default,
	 * and open regardless while one of their entries is the current page.
	 */
	const OPEN_KEY = 'yoal.nav.open-groups';
	let opened = $state<string[]>([]);
	// Read after hydration, so the server's markup (closed) and the first client render agree.
	onMount(() => {
		opened = readOpened();
	});

	function readOpened(): string[] {
		try {
			const raw = localStorage.getItem(OPEN_KEY);
			const parsed: unknown = raw ? JSON.parse(raw) : [];
			return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
		} catch {
			return [];
		}
	}

	function toggleGroup(id: string) {
		opened = opened.includes(id) ? opened.filter((other) => other !== id) : [...opened, id];
		try {
			localStorage.setItem(OPEN_KEY, JSON.stringify(opened));
		} catch {
			// Private windows and blocked storage: the group still opens, it is just not remembered.
		}
	}

	const groupOpen = (group: MainNavGroup) =>
		opened.includes(group.id) || group.items.some((item) => mainNavItemActive(item, pathname));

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
		{#if group.collapsible}
			{@const open = groupOpen(group)}
			{@const active = group.items.some((item) => mainNavItemActive(item, pathname))}
			<!-- One row that opens the group; while a page in it is open, the group stays open. -->
			<Sidebar.Menu>
				<Sidebar.MenuItem>
					<Sidebar.MenuButton
						size="sm"
						class="{ROW} text-sidebar-foreground/70 aria-disabled:cursor-default"
						tooltipContent={group.items.map((item) => item.label).join(', ')}
						aria-expanded={open}
						aria-controls="main-nav-{group.id}"
						aria-disabled={active}
						onclick={() => {
							// Stays open while you are on one of its pages.
							if (!active) toggleGroup(group.id);
						}}
					>
						<EllipsisIcon aria-hidden="true" />
						<span>{group.label}</span>
						<ChevronRightIcon
							class="ml-auto transition-transform duration-150 {open ? 'rotate-90' : ''}"
							aria-hidden="true"
						/>
					</Sidebar.MenuButton>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
			{#if open}
				<Sidebar.Menu id="main-nav-{group.id}" aria-label={group.label}>
					{#each group.items as item (item.id)}
						{@render entry(item)}
					{/each}
				</Sidebar.Menu>
			{/if}
		{:else}
			{#if group.label}
				<Sidebar.GroupLabel class={GROUP_LABEL}>{group.label}</Sidebar.GroupLabel>
			{/if}
			<Sidebar.Menu>
				{#each group.items as item (item.id)}
					{@render entry(item)}
				{/each}
			</Sidebar.Menu>
		{/if}
	</Sidebar.Group>
	{#if underHome && index === 0}
		{@render pinnedGroup()}
	{/if}
{/each}
