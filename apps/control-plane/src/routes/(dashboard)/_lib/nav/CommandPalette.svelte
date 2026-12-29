<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { browser } from '$app/env';
	import { afterNavigate, goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import BellIcon from '@lucide/svelte/icons/bell';
	import CloudOffIcon from '@lucide/svelte/icons/cloud-off';
	import CylinderIcon from '@lucide/svelte/icons/cylinder';
	import DatabaseIcon from '@lucide/svelte/icons/database';
	import FolderKanbanIcon from '@lucide/svelte/icons/folder-kanban';
	import GitBranchIcon from '@lucide/svelte/icons/git-branch';
	import InboxIcon from '@lucide/svelte/icons/inbox';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import ServerCrashIcon from '@lucide/svelte/icons/server-crash';
	import ServerIcon from '@lucide/svelte/icons/server';
	import ShipWheelIcon from '@lucide/svelte/icons/ship-wheel';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
	import TargetIcon from '@lucide/svelte/icons/target';
	import ZapIcon from '@lucide/svelte/icons/zap';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Kbd } from '#lib/components/ui/kbd/index.js';
	import { useSidebar } from '#lib/components/ui/sidebar/context.svelte.js';
	import { paletteShortcutClaimed } from '#lib/nav/shortcut-owners.js';
	import type { LayoutData } from '../../$types';
	import { AREA_LABELS, GROUP_LABELS, areaOf } from '../../settings/_lib/sections.js';
	import { areaSections } from '../../settings/_lib/subnav.js';
	import {
		MAIN_NAV_FOOTER,
		mainNavItemVisible,
		visibleMainNav,
		type MainNavHref,
		type MainNavIcon
	} from './main-nav.js';
	import {
		ACTIONS,
		GO_TO,
		buildIndex,
		emptyState,
		groupEntries,
		resourceEntry,
		searchPalette,
		type PaletteEntry,
		type PaletteKind,
		type PaletteResources
	} from './palette-index.js';
	import {
		currentRecents,
		destinationForPath,
		pushRecent,
		readRecents,
		recentsKey,
		writeRecents
	} from './palette-recents.js';
	import { palette } from './palette-state.svelte.js';

	/**
	 * "Jump to…" (D317): every page, Settings and Platform section, a few actions and every named
	 * resource this person may open, one step away. Opened by `palette.open` or ⌘K / Ctrl+K.
	 *
	 * Closed, it costs one keydown listener and a note of each page visited (for "Recent"). The
	 * index is built from the navigation registries only when something reads it, and resources
	 * are fetched when the palette opens.
	 */

	const uid = $props.id();
	const sidebar = useSidebar();

	/**
	 * The dashboard layout's data: who is looking, and what they may see. Passed in, not read from
	 * `page.data`: a page may return a `can` of its own there (a project does), which would hide
	 * the Platform sections and the create actions while that page is open.
	 */
	let { data }: { data: LayoutData } = $props();
	const mac = browser && /Mac|iPhone|iPad/.test(navigator.platform);

	const may = (permission: string) => (data.permissions as readonly string[]).includes(permission);

	/**
	 * Pages no registry lists, and shortcuts into flows that exist. Each `resolve()` is its own
	 * call, and each entry is shown under the same test as the page's own way in.
	 */
	function extras(): Array<{ show: boolean; icon: MainNavIcon; entry: PaletteEntry }> {
		const pageEntry = (
			id: string,
			label: string,
			href: string,
			keywords: string[]
		): PaletteEntry => ({
			id: `page:${id}`,
			kind: 'page',
			label,
			href,
			group: GO_TO,
			context: GO_TO,
			keywords
		});
		const actionEntry = (
			id: string,
			label: string,
			href: string,
			keywords: string[]
		): PaletteEntry => ({
			id: `action:${id}`,
			kind: 'action',
			label,
			href,
			group: ACTIONS,
			context: ACTIONS,
			keywords
		});
		return [
			// Operator pages that live in an area's pane, not in Settings or Platform (D317).
			{
				show: data.can.configurePlatform,
				icon: TargetIcon,
				entry: {
					...pageEntry('slo', 'SLOs', resolve('/(dashboard)/alerts/slo'), [
						'slo',
						'service level objective',
						'error budget',
						'burn rate',
						'availability target'
					]),
					context: 'Alerts'
				}
			},
			{
				show: data.can.viewPlatform,
				icon: ServerCrashIcon,
				entry: {
					...pageEntry('server-errors', 'Server errors', resolve('/(dashboard)/errors/platform'), [
						'control plane errors',
						'platform errors',
						'exceptions',
						'crash',
						'500'
					]),
					context: 'Errors'
				}
			},
			{
				show: true,
				icon: BellIcon,
				entry: pageEntry('notifications', 'Notifications', resolve('/(dashboard)/notifications'), [
					'inbox',
					'history',
					'bell'
				])
			},
			{
				show: data.can.administerPlatform,
				icon: SparklesIcon,
				entry: pageEntry('whats-new', 'What’s new', resolve('/(dashboard)/whats-new'), [
					'whats new',
					'changelog',
					'release notes'
				])
			},
			{
				show: data.features.cloudShell,
				icon: SquareTerminalIcon,
				entry: pageEntry('cloud-shell', 'Cloud shell', resolve('/(dashboard)/cloud-shell'), [
					'terminal',
					'console',
					'cli'
				])
			},
			{
				show: data.can.createProject,
				icon: PlusIcon,
				entry: actionEntry('new-project', 'New project', resolve('/(dashboard)/new'), [
					'create',
					'add',
					'template',
					'site',
					'app'
				])
			},
			{
				show: data.can.createProject,
				icon: GitBranchIcon,
				entry: actionEntry('deploy-git', 'Deploy from Git', resolve('/(dashboard)/new/github'), [
					'github',
					'gitlab',
					'gitea',
					'forgejo',
					'repository',
					'import'
				])
			},
			{
				show: data.features.functions && data.can.createProject,
				icon: PlusIcon,
				entry: actionEntry('new-function', 'New function', resolve('/(dashboard)/functions/new'), [
					'create',
					'add',
					'worker'
				])
			},
			{
				show: data.features.cron && may('cron:read') && may('cron:create'),
				icon: PlusIcon,
				entry: actionEntry('new-schedule', 'New schedule', resolve('/(dashboard)/cron/new'), [
					'create',
					'add',
					'cron',
					'scheduled job'
				])
			},
			// The four below open their list page's create dialog, as its own "Create" button does.
			{
				show: may('database:create'),
				icon: PlusIcon,
				entry: actionEntry(
					'new-database',
					'New database',
					`${resolve('/(dashboard)/databases')}?new=1`,
					['create', 'add', 'postgres', 'mysql', 'redis']
				)
			},
			{
				show: may('storage:create'),
				icon: PlusIcon,
				entry: actionEntry(
					'new-storage',
					'New storage',
					`${resolve('/(dashboard)/storage')}?new=1`,
					['create', 'add', 'bucket', 's3']
				)
			},
			{
				show: data.features.brokers && may('broker:create'),
				icon: PlusIcon,
				entry: actionEntry('new-queue', 'New queue', `${resolve('/(dashboard)/brokers')}?new=1`, [
					'create',
					'add',
					'broker',
					'nats'
				])
			},
			{
				show: data.features.kubernetes && may('kubernetes:create'),
				icon: PlusIcon,
				entry: actionEntry(
					'new-cluster',
					'New Kubernetes cluster',
					`${resolve('/(dashboard)/kubernetes')}?new=1`,
					['create', 'add', 'k3s', 'k8s']
				)
			}
		];
	}

	/** Pages, sections and actions for this viewer, with the icon each row draws. */
	const catalogue = $derived.by(() => {
		const icons: Record<string, MainNavIcon> = {};
		const items = [
			...visibleMainNav(data).flatMap((group) => group.items),
			...MAIN_NAV_FOOTER.filter((item) => mainNavItemVisible(item, data))
		];
		const nav = items.map((item) => {
			icons[`nav:${item.id}`] = item.icon;
			for (const tab of item.also ?? []) icons[`tab:${item.id}:${tab.label}`] = item.icon;
			return {
				id: item.id,
				label: item.label,
				href: resolve(item.href),
				keywords: item.keywords,
				// A tab is registered by path alone; `resolve()` takes one, but not as this union's type.
				tabs: item.also?.map((tab) => ({
					label: tab.label,
					href: resolve(tab.path as unknown as MainNavHref),
					keywords: tab.keywords
				}))
			};
		});
		const sections = [...areaSections('settings', data), ...areaSections('platform', data)].map(
			(entry) => {
				icons[`section:${entry.id}`] = entry.icon;
				return {
					id: entry.id,
					label: entry.label,
					href: resolve(entry.href),
					summary: entry.summary,
					keywords: entry.keywords,
					area: AREA_LABELS[areaOf(entry)],
					group: GROUP_LABELS[entry.group]
				};
			}
		);
		const shown = extras().filter((extra) => extra.show);
		for (const extra of shown) icons[extra.entry.id] = extra.icon;
		return {
			index: buildIndex({ nav, sections, extras: shown.map((extra) => extra.entry) }),
			icons
		};
	});

	const KIND_ICONS: Partial<Record<PaletteKind, MainNavIcon>> = {
		project: FolderKanbanIcon,
		function: ZapIcon,
		database: DatabaseIcon,
		storage: CylinderIcon,
		bucket: CylinderIcon,
		queue: InboxIcon,
		cluster: ShipWheelIcon,
		node: ServerIcon
	};

	function iconFor(entry: PaletteEntry): MainNavIcon {
		return catalogue.icons[entry.id] ?? KIND_ICONS[entry.kind] ?? SearchIcon;
	}

	/** Resources by name, from `/palette/resources`. Kept between openings, refreshed when stale. */
	let resources = $state.raw<PaletteEntry[]>([]);
	let resourcesState = $state<'idle' | 'loading' | 'ready' | 'failed'>('idle');
	/** The list is whole, so a recent resource missing from it is gone. */
	let resourcesWhole = $state(false);
	let loadedAt = 0;
	let loadedFor = '';
	const FRESH_MS = 60_000;

	async function loadResources() {
		const org = data.org.id;
		if (resourcesState === 'loading') return;
		if (resourcesState === 'ready' && loadedFor === org && Date.now() - loadedAt < FRESH_MS) return;
		if (loadedFor !== org) {
			resources = [];
			resourcesWhole = false;
		}
		resourcesState = 'loading';
		try {
			const response = await fetch(resolve('/(dashboard)/palette/resources'), {
				headers: { accept: 'application/json' }
			});
			if (!response.ok) throw new Error(String(response.status));
			const body = (await response.json()) as PaletteResources;
			resources = body.resources.map(resourceEntry);
			resourcesWhole = !body.truncated;
			loadedAt = Date.now();
			loadedFor = org;
			resourcesState = 'ready';
		} catch {
			// Pages, sections and actions still work; the next opening tries again.
			resourcesState = 'failed';
		}
	}

	const index = $derived([...catalogue.index, ...resources]);

	/** Try the resource list again, and give the input back its focus for the next keystroke. */
	async function retryResources() {
		await loadResources();
		document.getElementById(`${uid}-input`)?.focus();
	}

	let query = $state('');
	/** The highlighted row, counted across every heading. */
	let active = $state(0);
	let recents = $state.raw<PaletteEntry[]>([]);
	let list = $state<HTMLDivElement | null>(null);

	const trimmed = $derived(query.trim());
	/** Headings and rows, each row numbered in the order the arrow keys walk them. */
	const groups = $derived.by(() => {
		if (!palette.open) return [];
		// Where you already are is not somewhere to jump to: "Recent" starts at the page before.
		const here = destinationForPath(page.url.pathname, index)?.id;
		const found = trimmed
			? groupEntries(searchPalette(index, trimmed))
			: emptyState(
					index,
					currentRecents(recents, index, resourcesWhole).filter((entry) => entry.id !== here)
				);
		let at = 0;
		return found.map((group) => ({
			heading: group.heading,
			rows: group.items.map((entry) => ({ entry, at: at++ }))
		}));
	});
	const rows = $derived(groups.flatMap((group) => group.rows));
	/** Results can shrink under the highlight (resources arriving), so it is clamped when read. */
	const activeAt = $derived(Math.min(active, rows.length - 1));
	const announcement = $derived(
		!trimmed
			? ''
			: rows.length === 0
				? `No match for ${trimmed}`
				: `${rows.length} ${rows.length === 1 ? 'result' : 'results'}`
	);

	const optionId = (at: number) => `${uid}-option-${at}`;

	/** Recents are kept per person and per organisation: most of what they name belongs to one. */
	const recentsAt = () => recentsKey(data.user.id, data.org.id);

	function remember(entry: PaletteEntry) {
		const key = recentsAt();
		const next = pushRecent(readRecents(key), entry);
		writeRecents(key, next);
		recents = next;
	}

	/** Each opening starts clean, with this browser's recents and a current resource list. */
	$effect(() => {
		if (!palette.open) return;
		untrack(() => {
			query = '';
			active = 0;
			recents = readRecents(recentsAt());
			void loadResources();
		});
	});

	/** The address the palette just sent the browser to: its row is already the newest recent. */
	let opened: string | null = null;

	afterNavigate(({ to }) => {
		palette.open = false;
		const url = to?.url ?? page.url;
		const skip = opened === url.pathname + url.search;
		opened = null;
		if (skip) return;
		// "Recent" also covers pages reached any other way.
		const visited = destinationForPath(url.pathname, index);
		if (visited && readRecents(recentsAt())[0]?.id !== visited.id) remember(visited);
	});

	/**
	 * A create dialog opens from `?new=1` only as its page mounts, so reaching it from that same
	 * page needs a fresh load.
	 */
	function needsReload(entry: PaletteEntry): boolean {
		const [path, search] = entry.href.split('?');
		return entry.kind === 'action' && search !== undefined && path === page.url.pathname;
	}

	function open(entry: PaletteEntry, newTab: boolean) {
		remember(entry);
		palette.open = false;
		if (newTab) {
			window.open(entry.href, '_blank', 'noopener');
			return;
		}
		if (sidebar.isMobile) sidebar.setOpenMobile(false);
		opened = entry.href;
		if (needsReload(entry)) {
			window.location.assign(entry.href);
			return;
		}
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- a resolve() path, or an in-app path built by the resource endpoint
		void goto(entry.href);
	}

	async function highlight(at: number) {
		active = at;
		await tick();
		document.getElementById(optionId(at))?.scrollIntoView({ block: 'nearest' });
	}

	function onShortcut(event: KeyboardEvent) {
		if (event.key?.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey)) return;
		if (event.altKey || event.shiftKey) return;
		// Open, the key closes it, whatever is underneath.
		if (palette.open) {
			event.preventDefault();
			palette.open = false;
			return;
		}
		if (event.defaultPrevented) return;
		// In a terminal Ctrl+K is the shell's own (kill to end of line); ⌘K still opens the palette.
		if (!event.metaKey && event.target instanceof Element && event.target.closest('.xterm')) return;
		// The Logs Explorer and the database Studio had the key first and keep it while in use; the
		// sidebar's "Jump to…" button opens the palette there.
		if (paletteShortcutClaimed()) return;
		event.preventDefault();
		palette.open = true;
	}

	function onInputKeydown(event: KeyboardEvent) {
		// Enter that confirms an IME composition is not "open this row".
		if (event.isComposing) return;
		const last = rows.length - 1;
		switch (event.key) {
			case 'ArrowDown':
				event.preventDefault();
				if (last >= 0) void highlight(activeAt >= last ? 0 : activeAt + 1);
				break;
			case 'ArrowUp':
				event.preventDefault();
				if (last >= 0) void highlight(activeAt <= 0 ? last : activeAt - 1);
				break;
			case 'Home':
				event.preventDefault();
				if (last >= 0) void highlight(0);
				break;
			case 'End':
				event.preventDefault();
				if (last >= 0) void highlight(last);
				break;
			case 'Enter': {
				event.preventDefault();
				const row = rows[activeAt];
				if (row) open(row.entry, event.metaKey || event.ctrlKey);
				break;
			}
		}
	}

	/** Under the heading "System", "System · Servers" says only "Servers": the heading said the rest. */
	function contextUnder(context: string, heading: string): string {
		const prefix = `${heading} · `;
		return context.startsWith(prefix) ? context.slice(prefix.length) : context;
	}

	function onInput() {
		active = 0;
		if (list) list.scrollTop = 0;
	}

	/** Pressing a row must not take focus from the input: typing and the arrow keys go on working. */
	function keepFocus(event: MouseEvent) {
		if (event.button === 0) event.preventDefault();
	}

	function onOptionClick(event: MouseEvent, entry: PaletteEntry) {
		// A modified click is the browser's: it opens the link in a new tab or window.
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			remember(entry);
			palette.open = false;
			return;
		}
		event.preventDefault();
		open(entry, false);
	}
</script>

<svelte:window onkeydown={onShortcut} />

<Dialog.Root bind:open={palette.open}>
	<Dialog.Content
		showCloseButton={false}
		class="top-4 flex max-h-[min(60svh,34rem)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:top-[12svh] sm:max-h-[min(70svh,34rem)] sm:max-w-xl"
	>
		<!-- The input is the only tab stop (with Retry, while resources failed), so the dialog focuses
		     it on opening and returns focus to whatever opened it on closing. -->
		<Dialog.Title class="sr-only">Jump to…</Dialog.Title>
		<Dialog.Description class="sr-only">
			Search pages, settings and resources by name. Arrow keys move, Enter opens, and
			{mac ? 'Command' : 'Control'} with Enter opens in a new tab.
		</Dialog.Description>

		<div class="flex shrink-0 items-center gap-2.5 border-b px-4">
			<SearchIcon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
			<label class="sr-only" for="{uid}-input">Jump to a page, setting or resource</label>
			<input
				id="{uid}-input"
				bind:value={query}
				type="text"
				role="combobox"
				aria-expanded={rows.length > 0}
				aria-controls="{uid}-list"
				aria-activedescendant={rows.length > 0 ? optionId(activeAt) : undefined}
				aria-autocomplete="list"
				autocomplete="off"
				autocapitalize="off"
				autocorrect="off"
				spellcheck="false"
				enterkeyhint="go"
				placeholder="Jump to a page, setting or resource…"
				class="h-12 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
				oninput={onInput}
				onkeydown={onInputKeydown}
			/>
			<Kbd class="hidden sm:inline-flex">esc</Kbd>
		</div>

		<p class="sr-only" role="status" aria-live="polite">{announcement}</p>

		{#if rows.length > 0}
			<div
				id="{uid}-list"
				bind:this={list}
				role="listbox"
				aria-label="Destinations"
				class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
			>
				{#each groups as group, g (group.heading)}
					<div role="group" aria-labelledby="{uid}-group-{g}" class="not-first:mt-1.5">
						<div
							id="{uid}-group-{g}"
							class="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
						>
							{group.heading}
						</div>
						{#each group.rows as row (row.at)}
							{@const Icon = iconFor(row.entry)}
							<!-- eslint-disable svelte/no-navigation-without-resolve -- a resolve() path, or an in-app path built by the resource endpoint -->
							<a
								id={optionId(row.at)}
								role="option"
								aria-selected={row.at === activeAt}
								tabindex="-1"
								href={row.entry.href}
								class="flex items-center gap-3 rounded-lg px-2 py-2 outline-none aria-selected:bg-accent aria-selected:text-accent-foreground"
								onmousedown={keepFocus}
								onclick={(event) => onOptionClick(event, row.entry)}
								onpointermove={() => (active = row.at)}
							>
								<Icon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
								<span class="min-w-0 flex-1">
									<span class="block truncate font-medium">{row.entry.label}</span>
									{#if row.entry.summary}
										<span class="block truncate text-xs text-muted-foreground">
											{row.entry.summary}
										</span>
									{/if}
								</span>
								<!-- The heading already says "Go to" or "Actions"; under "Recent" every row says where it leads. -->
								{#if row.entry.context && row.entry.context !== group.heading}
									<span class="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
										{contextUnder(row.entry.context, group.heading)}
									</span>
								{/if}
							</a>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
						{/each}
					</div>
				{/each}
			</div>
		{:else}
			<p class="px-4 py-10 text-center text-sm text-muted-foreground">
				{#if trimmed}
					No match for “<span class="font-medium break-all text-foreground">{trimmed}</span>”.
				{:else}
					Type to find a page, a setting or a resource by name.
				{/if}
			</p>
		{/if}

		{#if resourcesState === 'failed'}
			<!-- Pages, sections and actions still work; only resources by name are missing (D362). -->
			<div
				class="flex shrink-0 items-center gap-2.5 border-t px-4 py-2 text-sm text-muted-foreground"
				role="status"
			>
				<CloudOffIcon class="size-4 shrink-0" aria-hidden="true" />
				<span class="min-w-0 flex-1 truncate">Resources unavailable</span>
				<Button size="sm" variant="outline" class="h-7" onclick={retryResources}>
					<RotateCwIcon aria-hidden="true" />Retry
				</Button>
			</div>
		{/if}

		<div
			class={[
				'shrink-0 items-center gap-3 border-t px-4 py-2 text-xs text-muted-foreground',
				resourcesState === 'loading' ? 'flex' : 'hidden sm:flex'
			]}
		>
			<span class="min-w-0 flex-1 truncate">
				{#if resourcesState === 'loading'}
					Loading projects and other resources…
				{/if}
			</span>
			<span class="hidden items-center gap-3 sm:flex">
				<span class="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd>move</span>
				<span class="flex items-center gap-1"><Kbd>↵</Kbd>open</span>
				<span class="flex items-center gap-1"
					><Kbd>{mac ? '⌘' : 'Ctrl'}</Kbd><Kbd>↵</Kbd>new tab</span
				>
			</span>
		</div>
	</Dialog.Content>
</Dialog.Root>
