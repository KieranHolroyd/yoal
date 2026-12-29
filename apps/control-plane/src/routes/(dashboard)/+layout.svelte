<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { browser } from '$app/env';
	import { QueryClientProvider, createQuery } from '@tanstack/svelte-query';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import KeyboardIcon from '@lucide/svelte/icons/keyboard';
	import LogOutIcon from '@lucide/svelte/icons/log-out';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import UserRoundIcon from '@lucide/svelte/icons/user-round';
	import AssistantLauncher from '#lib/assistant/AssistantLauncher.svelte';
	import AssistantTour from '#lib/assistant/AssistantTour.svelte';
	import { authClient } from '#lib/auth-client.js';
	import OrgSwitcher from '#lib/components/yoal/OrgSwitcher.svelte';
	import ThemeToggle from '#lib/components/yoal/ThemeToggle.svelte';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Breadcrumb from '#lib/components/ui/breadcrumb/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import { Kbd } from '#lib/components/ui/kbd/index.js';
	import { Separator } from '#lib/components/ui/separator/index.js';
	import * as Sidebar from '#lib/components/ui/sidebar/index.js';
	import AttentionBanner from '#lib/inbox/AttentionBanner.svelte';
	import InboxButton from '#lib/inbox/InboxButton.svelte';
	import NotificationCenter from '#lib/inbox/NotificationCenter.svelte';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { createDashboardQueryClient } from '#lib/query.js';
	import { lockStepUp } from '#lib/verify.svelte.js';
	import type { LayoutProps } from './$types';
	import { getOverview, keys as alertKeys } from './alerts/_lib/api.js';
	import { pane as slidePane } from '#lib/nav/pane-transition.js';
	import { provideSubnavLocal } from '#lib/nav/subnav-local.svelte.js';
	import SubnavPane from '#lib/nav/SubnavPane.svelte';
	import CloudShellButton from './_lib/CloudShellButton.svelte';
	import CloudShellDrawer from './_lib/CloudShellDrawer.svelte';
	import CommandPalette from './_lib/nav/CommandPalette.svelte';
	import MainNav, { type MainNavBadge } from './_lib/nav/MainNav.svelte';
	import {
		MAIN_NAV_FOOTER,
		allMainNavItems,
		mainNavItemActive,
		mainNavItemVisible,
		visibleMainNav,
		type MainNavHref
	} from './_lib/nav/main-nav.js';
	import ShortcutsOverlay from './_lib/nav/ShortcutsOverlay.svelte';
	import { countOpenings } from './_lib/nav/count-openings.js';
	import { palette, shortcutsOverlay } from './_lib/nav/palette-state.svelte.js';
	import { providePins } from './_lib/nav/pins.svelte.js';
	import { subnavFor } from './_lib/subnav.js';
	import { provideViewerSections } from './settings/_lib/section-context.js';
	import {
		AREA_LABELS,
		areaForPath,
		listedSection,
		section,
		sectionForPath
	} from './settings/_lib/sections.js';

	let { data, children }: LayoutProps = $props();

	/** Client-side reads (tails, polled status, lazily loaded files); see `#lib/query`. */
	const queryClient = createDashboardQueryClient();

	/** Firing alerts for the sidebar badge; shares the Alerts page's cached overview. */
	const alertsOverview = createQuery(
		() => ({
			queryKey: alertKeys.overview,
			queryFn: ({ signal }) => getOverview(signal),
			enabled: browser && data.permissions.includes('metrics:read'),
			refetchInterval: 60_000,
			retry: false
		}),
		() => queryClient
	);
	const firing = $derived(alertsOverview.data?.counts.firing ?? 0);
	/** Changes to review since the last visit to What's new: the inbox notice carries it (D315). */
	const whatsNewCount = $derived(
		inbox.notices.find((notice) => notice.id === 'whats-new')?.count ?? 0
	);

	/** The palette's shortcut as this person's keyboard shows it. */
	const shortcut = $derived(
		browser && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'
	);

	/** The entries this person sees (D317); the registry is `_lib/nav/main-nav.ts`. */
	const groups = $derived(visibleMainNav(data));
	/** Settings and Docs: fixed above the account menu, outside the list that scrolls. */
	const footerNav = $derived(MAIN_NAV_FOOTER.filter((item) => mainNavItemVisible(item, data)));

	/** Whether the sidebar's list continues past its top or bottom edge; each draws a fade. */
	const edges = $state({ top: false, bottom: false });

	/**
	 * Keeps `edges` true to one pane's scroll position, and brings the current entry into view
	 * when the pane opens on one below the fold (System admins, a long Settings list).
	 */
	function scrollEdges(node: HTMLElement) {
		const update = () => {
			edges.top = node.scrollTop > 1;
			edges.bottom = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
		};
		node.addEventListener('scroll', update, { passive: true });
		// The pane's own box changes with the window; its content with pins, counts and permissions.
		const resized = new ResizeObserver(update);
		resized.observe(node);
		const changed = new MutationObserver(update);
		changed.observe(node, { childList: true, subtree: true });
		node.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
		update();
		return {
			destroy() {
				node.removeEventListener('scroll', update);
				resized.disconnect();
				changed.disconnect();
			}
		};
	}
	/** Pinned pages (D317), by context: the main navigation lists them, every pane toggles them. */
	providePins(() => data);
	/** The sections this person may open, for the tabs a merged section's header draws. */
	provideViewerSections(() => data);
	/** Which pages get opened, as anonymous daily totals (D527). */
	countOpenings(() => data.countOpenings);
	/** Breadcrumbs name every entry, visible or not, so a deep link still reads correctly. */
	const nav = allMainNavItems();
	type CrumbRoute = MainNavHref | '/(dashboard)/new';

	const badges = $derived<Record<string, MainNavBadge | undefined>>({
		alerts: { count: firing, label: 'firing alerts', tone: 'danger' },
		errors: { count: data.errorCount ?? 0, label: 'unresolved errors' }
	});

	let signingOut = $state(false);

	/**
	 * The notification centre (docs/NOTIFICATIONS.md §8): one live stream per tab for the bell,
	 * the banner strip, live toasts and every page that follows a job.
	 */
	$effect(() => {
		inbox.start();
		return () => inbox.stop();
	});

	/**
	 * Inside an area (Settings, a project, a database…) the sidebar swaps the main navigation for
	 * that area's sections. Builders read route data only, so the server renders the same pane.
	 */
	const subnav = $derived(subnavFor(page.route.id, page.data, page.url, data));

	/** The owning page's in-place tab state and counts, while it is mounted. */
	const subnavLocal = provideSubnavLocal();
	const paneLocal = $derived(
		subnav && subnavLocal.current?.key === subnav.key ? subnavLocal.current : null
	);

	/**
	 * Which pane shows, and which way the swap slides: deeper areas push in from the right,
	 * shallower ones slide back. Read by the pane transitions as they start.
	 */
	const motion = { key: 'main', depth: 0, dir: 0 };
	const paneKey = $derived.by(() => {
		const key = subnav?.key ?? 'main';
		const depth = subnav?.depth ?? 0;
		if (key !== motion.key) {
			motion.dir = Math.sign(depth - motion.depth);
			motion.key = key;
			motion.depth = depth;
		}
		return key;
	});

	/** Path segments whose label is not just the capitalised segment. */
	const CRUMB_LABELS: Record<string, string> = {
		'api-keys': 'API keys',
		'connected-apps': 'Connected apps',
		github: 'GitHub',
		usage: 'Usage & limits',
		slo: 'SLOs'
	};

	/** `route` is resolved when drawn; `href` is already a resolved path (a section's). */
	type Crumb = { label: string; route?: CrumbRoute; href?: string; mono?: boolean };

	/** Breadcrumbs from the URL: `/projects/foo` → Projects › foo. */
	const crumbs = $derived.by((): Crumb[] => {
		const segments = page.url.pathname.split('/').filter(Boolean);
		// The "new" hub and its templates sit under Projects.
		if (segments[0] === 'new') {
			const projects = nav.find((item) => item.path === '/projects')!;
			const template = (page.data as { template?: { name?: string } }).template;
			return [
				{ label: projects.label, route: projects.href },
				...(segments.length > 1
					? [
							{ label: 'New', route: '/(dashboard)/new' as const },
							{ label: template?.name ?? decodeURIComponent(segments[1]!) }
						]
					: [{ label: 'New' }])
			] as { label: string; route?: CrumbRoute; mono?: boolean }[];
		}
		const top = nav.find((item) => item.path === `/${segments[0] ?? ''}`);
		const out: Crumb[] = [];
		// The cloud shell lives in the header and its drawer, not the sidebar.
		if (segments[0] === 'cloud-shell') return [{ label: 'Cloud shell' }];
		// The System crumb opens the overview, for the people who may see it.
		const platformCrumb = (): Crumb =>
			data.can.viewPlatform
				? { label: AREA_LABELS.platform, href: resolve(section('platform-overview').href) }
				: { label: AREA_LABELS.platform };
		// A page that is a tab of a sidebar entry (Connections under Servers) sits below it, and below
		// System when the entry is one of its sections. A page further down (a pipeline's run) goes on
		// from the tab.
		let underTab = false;
		for (const item of nav) {
			const tab = item.also?.find((entry) => entry.path === `/${segments[0] ?? ''}`);
			if (!tab) continue;
			out.push(
				...(areaForPath(item.path) === 'platform' ? [platformCrumb()] : []),
				{ label: item.label, route: item.href },
				segments.length > 1
					? { label: tab.label, href: resolve(tab.path as unknown as MainNavHref) }
					: { label: tab.label }
			);
			if (segments.length === 1) return out;
			underTab = true;
		}
		// A Settings or System section: the area, then the section's own name (and its tab, if any).
		const area = areaForPath(page.url.pathname);
		const entry = area ? sectionForPath(page.url.pathname) : undefined;
		if (area && entry && entry.id !== 'general') {
			const home = area === 'platform' ? section('platform-overview') : section('general');
			if (entry.id === home.id) return [{ label: AREA_LABELS[area] }];
			const listed = listedSection(entry);
			const rest = segments.slice(entry.path.split('/').filter(Boolean).length);
			// General is the area itself, so its tab (Export) sits straight under Settings.
			const parents: Crumb[] =
				listed.id === entry.id || listed.id === home.id
					? []
					: [{ label: listed.label, href: resolve(listed.href) }];
			const label = entry.tabOf ? (entry.tabLabel ?? entry.label) : entry.label;
			return [
				area === 'platform'
					? platformCrumb()
					: { label: AREA_LABELS[area], href: resolve(home.href) },
				...parents,
				...(rest.length > 0 && !entry.also?.includes(page.url.pathname)
					? [
							{ label, href: resolve(entry.href) },
							...rest.map((raw) => ({ label: decodeURIComponent(raw), mono: true }))
						]
					: [{ label }])
			];
		}
		if (top) out.push({ label: top.label, route: segments.length > 1 ? top.href : undefined });
		// Registry repositories are paths (`org/name`): one crumb, not one per segment.
		if (top?.path === '/registry' && segments.length > 1) {
			out.push({ label: segments.slice(1).map(decodeURIComponent).join('/'), mono: true });
			return out;
		}
		const isProject =
			top?.path === '/projects' ||
			top?.path === '/functions' ||
			top?.path === '/databases' ||
			top?.path === '/storage' ||
			top?.path === '/brokers' ||
			underTab ||
			top?.path === '/cron';
		for (const [index, raw] of segments.slice(1).entries()) {
			const segment = decodeURIComponent(raw);
			// The control plane's own errors sit in the Errors pane under "Platform"; the page is
			// called Server errors, and an issue below it links back to the list.
			if (index === 0 && segment === 'platform' && top?.path === '/errors') {
				out.push(
					segments.length > 2
						? { label: 'Server errors', href: resolve('/(dashboard)/errors/platform') }
						: { label: 'Server errors' }
				);
				continue;
			}
			// `/functions/new` and `/cron/new` are pages, not a function or schedule called "new".
			if (
				index === 0 &&
				segment === 'new' &&
				(top?.path === '/functions' || top?.path === '/cron')
			) {
				out.push({ label: 'New' });
				continue;
			}
			out.push({
				label: isProject
					? segment
					: (CRUMB_LABELS[segment] ??
						segment.charAt(0).toUpperCase() + segment.slice(1).replace(/-/g, ' ')),
				mono: isProject
			});
		}
		// A page whose URL carries an id (e.g. /dashboards/dsh_…) names its last crumb; `null`
		// (not found) shows the raw id instead of a capitalised one.
		const named = page.data as { crumbLabel?: string | null };
		if ('crumbLabel' in named && out.length > 1) {
			const raw = decodeURIComponent(segments.at(-1)!);
			out[out.length - 1] = named.crumbLabel
				? { label: named.crumbLabel }
				: { label: raw, mono: true };
		}
		return out;
	});

	/**
	 * The tab's title, from the breadcrumbs, deepest first: `shop · Projects · Yoal` (D361). A page
	 * that sets its own `<title>` wins, because it renders after this layout.
	 */
	const documentTitle = $derived(
		[...crumbs.map((crumb) => crumb.label).reverse(), 'Yoal'].join(' · ')
	);

	const initials = $derived(
		data.user.name
			.split(/\s+/)
			.filter(Boolean)
			.slice(0, 2)
			.map((part) => part[0]?.toUpperCase() ?? '')
			.join('') || 'SK'
	);

	async function signOut() {
		signingOut = true;
		try {
			await authClient.signOut();
		} finally {
			await goto(resolve('/login'));
		}
	}

	async function lockVerification() {
		await lockStepUp();
	}
</script>

<svelte:head>
	<title>{documentTitle}</title>
	<meta
		name="description"
		content="Yoal operations dashboard: projects, deployments, nodes and audit."
	/>
</svelte:head>

<Sidebar.Provider open={data.sidebarOpen}>
	<Sidebar.Root collapsible="icon" variant="inset">
		<Sidebar.Header>
			<Sidebar.Menu class="gap-1.5">
				<Sidebar.MenuItem>
					<!-- The organisation you are working in, and the way to another one (IAM.md I5). -->
					<OrgSwitcher
						variant="sidebar"
						current={{ id: data.org.id, name: data.org.name }}
						role={data.role}
						orgs={data.orgs}
						canCreate={data.canCreateOrg}
						platformAdmin={data.can.manageOrgs}
					/>
				</Sidebar.MenuItem>
				<Sidebar.MenuItem>
					<Sidebar.MenuButton
						tooltipContent="Jump to… ({shortcut})"
						class="border bg-background text-muted-foreground shadow-xs hover:bg-background hover:text-foreground"
						data-yoal-target="nav.search"
						aria-keyshortcuts="Meta+K Control+K"
						onclick={() => (palette.open = true)}
					>
						<SearchIcon />
						<span class="flex-1 truncate">Jump to…</span>
						<Kbd class="ml-auto group-data-[collapsible=icon]:hidden">{shortcut}</Kbd>
					</Sidebar.MenuButton>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
		</Sidebar.Header>

		<Sidebar.Content class="relative overflow-hidden">
			{#key paneKey}
				<div
					class="absolute inset-0 no-scrollbar flex flex-col overflow-x-hidden overflow-y-auto bg-sidebar"
					in:slidePane={{ dir: motion.dir }}
					out:slidePane={{ dir: motion.dir }}
					use:scrollEdges
				>
					{#if subnav}
						<nav aria-label="{subnav.title} sections" class="contents">
							<SubnavPane
								nav={subnav}
								active={paneLocal?.active ?? subnav.active}
								counts={paneLocal?.counts}
								backHref={subnav.back.href}
								select={paneLocal?.select}
							/>
						</nav>
					{:else}
						<nav aria-label="Main" class="contents">
							<MainNav {groups} pathname={page.url.pathname} {badges} />
						</nav>
					{/if}
				</div>
			{/key}
			<!-- The list has no scrollbar, so a fade at an edge says there is more past it. -->
			<div
				class="pointer-events-none absolute inset-x-0 top-0 z-10 h-5 bg-linear-to-b from-sidebar to-transparent transition-opacity duration-150 {edges.top
					? 'opacity-100'
					: 'opacity-0'}"
				aria-hidden="true"
			></div>
			<div
				class="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-10 bg-linear-to-t from-sidebar to-transparent transition-opacity duration-150 {edges.bottom
					? 'opacity-100'
					: 'opacity-0'}"
				aria-hidden="true"
			></div>
		</Sidebar.Content>

		<Sidebar.Footer>
			{#if footerNav.length > 0}
				<!-- Settings and Docs never scroll away and stay put in every pane: side by side, or
				     stacked as icons when the sidebar is collapsed. -->
				<nav aria-label="Settings and help">
					<Sidebar.Menu class="grid grid-cols-2 gap-1 group-data-[collapsible=icon]:grid-cols-1">
						{#each footerNav as item (item.id)}
							<!-- Most Platform sections live under /settings/…: Settings is current only in its own pane. -->
							{@const active =
								item.id === 'settings'
									? subnav?.key === 'settings'
									: mainNavItemActive(item, page.url.pathname)}
							<Sidebar.MenuItem>
								<Sidebar.MenuButton
									isActive={active}
									tooltipContent={item.label}
									class="data-active:[&_svg]:text-brand"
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
							</Sidebar.MenuItem>
						{/each}
					</Sidebar.Menu>
				</nav>
			{/if}
			<Sidebar.Menu>
				<Sidebar.MenuItem>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger>
							{#snippet child({ props })}
								<Sidebar.MenuButton
									size="lg"
									class="data-open:bg-sidebar-accent data-open:text-sidebar-accent-foreground"
									{...props}
								>
									<Avatar.Root class="size-8 rounded-lg after:rounded-lg">
										<Avatar.Fallback class="rounded-lg text-xs font-medium"
											>{initials}</Avatar.Fallback
										>
									</Avatar.Root>
									<span class="grid flex-1 text-left text-sm leading-tight">
										<span class="truncate font-medium">{data.user.name}</span>
										<span class="truncate text-xs text-muted-foreground"
											>{data.user.email ?? data.org.name}</span
										>
									</span>
									<ChevronsUpDownIcon class="ml-auto size-4" />
								</Sidebar.MenuButton>
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content side="top" align="start" class="w-60">
							<DropdownMenu.Label class="font-normal">
								<p class="truncate text-sm font-medium text-foreground">{data.user.name}</p>
								<p class="truncate text-xs text-muted-foreground">{data.user.email ?? ''}</p>
							</DropdownMenu.Label>
							<DropdownMenu.Separator />
							<DropdownMenu.Item onSelect={() => goto(resolve('/(dashboard)/settings/account'))}>
								<UserRoundIcon />
								Account settings
							</DropdownMenu.Item>
							<DropdownMenu.Item onSelect={() => goto(resolve('/(dashboard)/settings'))}>
								<SettingsIcon />
								Organisation
							</DropdownMenu.Item>
							{#if data.can.administerPlatform}
								<DropdownMenu.Item onSelect={() => goto(resolve('/(dashboard)/whats-new'))}>
									<SparklesIcon />
									<span class="flex-1">What’s new</span>
									{#if whatsNewCount > 0}
										<span
											class="rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground"
										>
											{whatsNewCount}
										</span>
									{/if}
								</DropdownMenu.Item>
							{/if}
							<DropdownMenu.Separator />
							{#if data.stepUp?.fresh}
								<DropdownMenu.Item onSelect={lockVerification}>
									<ShieldCheckIcon />
									<span class="flex-1">
										Verified · {data.stepUp.minutesLeft} min
									</span>
									<span class="text-xs font-medium text-muted-foreground">Lock</span>
								</DropdownMenu.Item>
							{:else}
								<DropdownMenu.Item onSelect={() => goto(resolve('/(dashboard)/settings/account'))}>
									<ShieldCheckIcon />
									<span class="flex-1 text-muted-foreground">Not verified</span>
									<span class="text-xs font-medium text-muted-foreground">Verify</span>
								</DropdownMenu.Item>
							{/if}
							<DropdownMenu.Item onSelect={() => (shortcutsOverlay.open = true)}>
								<KeyboardIcon />
								<span class="flex-1">Keyboard shortcuts</span>
								<Kbd>?</Kbd>
							</DropdownMenu.Item>
							<DropdownMenu.Separator />
							<div class="flex items-center justify-between gap-2 px-2 py-1">
								<span class="text-sm text-muted-foreground">Theme</span>
								<ThemeToggle />
							</div>
							<DropdownMenu.Separator />
							<DropdownMenu.Item disabled={signingOut} onSelect={signOut}>
								<LogOutIcon />
								{signingOut ? 'Signing out…' : 'Sign out'}
							</DropdownMenu.Item>
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
		</Sidebar.Footer>
		<Sidebar.Rail />
	</Sidebar.Root>

	<Sidebar.Inset class="min-w-0">
		<header
			class="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b bg-background/80 px-4 backdrop-blur md:rounded-t-xl md:px-6"
		>
			<Sidebar.Trigger class="-ml-1" />
			<Separator orientation="vertical" class="mr-1 data-[orientation=vertical]:h-4" />
			<!-- One line at every width (D361): each crumb truncates, and below md the ones between the
			     first and the last fold into "…". -->
			<Breadcrumb.Root class="min-w-0 flex-1">
				<Breadcrumb.List class="flex-nowrap">
					<Breadcrumb.Item class="hidden max-w-48 min-w-0 md:inline-flex">
						<span class="truncate">{data.org.name}</span>
					</Breadcrumb.Item>
					{#each crumbs as crumb, i (i)}
						{@const middle = i > 0 && i < crumbs.length - 1}
						{#if i === 1 && crumbs.length > 2}
							<Breadcrumb.Separator class="md:hidden" />
							<Breadcrumb.Item class="shrink-0 md:hidden">
								<Breadcrumb.Ellipsis
									title={crumbs
										.slice(1, -1)
										.map((hidden) => hidden.label)
										.join(' › ')}
								/>
							</Breadcrumb.Item>
						{/if}
						<Breadcrumb.Separator class={i === 0 || middle ? 'hidden md:block' : ''} />
						<Breadcrumb.Item
							class={[
								'min-w-0',
								middle && 'hidden md:inline-flex',
								// The page you are on keeps the most room; the ones before it give way first.
								i === crumbs.length - 1 ? 'shrink' : 'max-w-[40%] shrink-[2] md:max-w-56'
							]}
						>
							{#if crumb.route}
								<Breadcrumb.Link href={resolve(crumb.route)} class="truncate" title={crumb.label}
									>{crumb.label}</Breadcrumb.Link
								>
							{:else if crumb.href}
								<!-- eslint-disable svelte/no-navigation-without-resolve -- the crumb's href is a resolve() path -->
								<Breadcrumb.Link href={crumb.href} class="truncate" title={crumb.label}
									>{crumb.label}</Breadcrumb.Link
								>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							{:else}
								<Breadcrumb.Page class={['truncate', crumb.mono && 'font-mono']} title={crumb.label}
									>{crumb.label}</Breadcrumb.Page
								>
							{/if}
						</Breadcrumb.Item>
					{/each}
				</Breadcrumb.List>
			</Breadcrumb.Root>
			<div class="ml-auto flex shrink-0 items-center gap-2">
				<Badge
					variant="outline"
					class="hidden font-mono font-normal text-muted-foreground sm:inline-flex"
					title="Content domain for deployed sites"
				>
					<GlobeIcon />*.{data.contentDomain}
				</Badge>
				{#if data.features.cloudShell}
					<CloudShellButton />
				{/if}
				<InboxButton />
			</div>
		</header>

		<!-- Conditions that change how the whole dashboard behaves (an org suspended); everything
		     else that used to be a banner is a notice in the bell (docs/NOTIFICATIONS.md §4). -->
		{#await data.notices then initial}
			<AttentionBanner {initial} class="px-4 pt-6 md:px-8" />
		{/await}

		<main class="mx-auto w-full max-w-[1320px] flex-1 px-4 py-6 md:px-8 md:py-8">
			<QueryClientProvider client={queryClient}>
				{@render children()}
			</QueryClientProvider>
		</main>

		<footer class="px-4 py-5 text-xs text-muted-foreground md:px-8">
			<div class="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-2">
				<span>Yoal control plane</span>
				<span class="font-mono">{data.platform.origin}</span>
			</div>
		</footer>

		<!-- The cloud shell (D236) docks at the bottom of every page and survives navigation. -->
		{#if data.features.cloudShell}
			<!-- Its terminal (ContainerShell) uses TanStack Query, like the pages. -->
			<QueryClientProvider client={queryClient}>
				<CloudShellDrawer />
			</QueryClientProvider>
		{/if}
	</Sidebar.Inset>

	<NotificationCenter />

	<!-- Jump to any page, section or resource (D317); opened from the sidebar or with ⌘K. -->
	<CommandPalette {data} />
	<!-- Every keyboard shortcut (D362); opened with ? or from the account menu. -->
	<ShortcutsOverlay
		viewer={{ assistant: data.assistant.enabled, cloudShell: data.features.cloudShell }}
	/>

	{#if data.assistant.enabled}
		<AssistantLauncher status={data.assistant} userId={data.user.id} />
		<AssistantTour />
	{/if}
</Sidebar.Provider>
