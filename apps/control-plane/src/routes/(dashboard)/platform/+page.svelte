<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import InfoIcon from '@lucide/svelte/icons/info';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { useNow } from '#lib/inbox/now.svelte.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import Panel from '../_lib/Panel.svelte';
	import SettingsHeader from '../settings/_lib/SettingsHeader.svelte';
	import type { BackupStatus } from '../settings/_lib/backup-status.js';
	import { areaOf, section, sectionForPath, type SectionId } from '../settings/_lib/sections.js';
	import { areaSections } from '../settings/_lib/subnav.js';
	import { profileLabel } from '../settings/high-availability/_lib/ha-setup.js';
	import {
		backupsCard,
		haCard,
		nodesCard,
		notificationsCard,
		organisationsCard,
		platformAttention,
		storageCard,
		updatesCard,
		type AvailableUpdate,
		type CardState,
		type PlatformAttention
	} from './_lib/overview.js';
	import type { PageProps } from './$types';

	/**
	 * Platform → Overview (D317): what an operator lands on. Problems and pending work first, each
	 * linking to the section that fixes it, then one card per subsystem. Only sections this viewer
	 * may open are linked or shown.
	 */
	let { data }: PageProps = $props();

	const overview = $derived(data.overview);
	/** Email, alerts and backups are the owner's to set up; null for everyone else. */
	const setup = $derived(data.hints.platform);

	/** Every section this viewer may open, in either pane. */
	const open = $derived(
		new Set<SectionId>(
			[...areaSections('platform', data), ...areaSections('settings', data)].map(
				(entry) => entry.id
			)
		)
	);

	/** A section's link, from the registry, so it follows the section if its route ever moves. */
	function link(id: SectionId, query = ''): string {
		return resolve(section(id).href) + query;
	}

	// --- the two streamed checks ----------------------------------------------------------------
	// `undefined` until the first answer. A reload keeps the last answer on screen while its own
	// check runs, so the list below never empties and refills.

	let backups = $state<BackupStatus | null | undefined>(undefined);
	let available = $state<AvailableUpdate>(undefined);

	$effect(() => {
		const check = setup?.backups;
		if (!check) return;
		let current = true;
		void check.then((status) => {
			if (current) backups = status;
		});
		return () => {
			current = false;
		};
	});

	$effect(() => {
		const check = data.availableUpdate;
		if (!check) return;
		let current = true;
		void check.then((update) => {
			if (current) available = update;
		});
		return () => {
			current = false;
		};
	});

	// --- when the verdict was reached (D375) --------------------------------------------------------
	// A tab left open keeps saying "Nothing needs attention" long after it was true. The time shown
	// is when this load's reads and both streamed checks had all answered.

	let checkedAt = $state<number | null>(null);
	let rechecking = $state(false);
	const now = useNow(30_000);
	$effect(() => {
		const loaded = Date.parse(data.checkedAt);
		const waits: Promise<unknown>[] = [];
		if (setup?.backups) waits.push(setup.backups);
		if (data.availableUpdate) waits.push(data.availableUpdate);
		let current = true;
		void Promise.allSettled(waits).then(() => {
			if (current) checkedAt = Math.max(loaded, Date.now());
		});
		return () => {
			current = false;
		};
	});
	const checkedLabel = $derived.by(() => {
		if (checkedAt === null) return null;
		const minutes = Math.floor(Math.max(0, now.value - checkedAt) / 60_000);
		if (minutes < 1) return 'Checked just now';
		if (minutes < 60) return `Checked ${minutes} min ago`;
		const hours = Math.floor(minutes / 60);
		return hours < 24 ? `Checked ${hours} h ago` : `Checked ${Math.floor(hours / 24)} d ago`;
	});

	async function recheck() {
		rechecking = true;
		try {
			await invalidateAll();
		} finally {
			rechecking = false;
		}
	}

	const checking = $derived(
		(setup !== null && backups === undefined) ||
			(data.availableUpdate !== null && available === undefined)
	);

	// --- needs attention ------------------------------------------------------------------------

	/** Notices the facts below already cover, whether or not this person dismissed them. */
	const COVERED = new Set<string>(['update-available', 'update-approval', 'storage-onboarding']);

	/** Standing warnings from the notification centre that a Platform section resolves. */
	const notices = $derived(
		inbox.notices.flatMap((notice): PlatformAttention[] => {
			if (COVERED.has(notice.id) || !notice.href) return [];
			if (notice.severity !== 'critical' && notice.severity !== 'warning') return [];
			const entry = sectionForPath(notice.href.split('?')[0]!);
			if (!entry || areaOf(entry) !== 'platform') return [];
			return [
				{
					id: `notice:${notice.id}`,
					tone: notice.severity === 'critical' ? 'danger' : 'warning',
					title: notice.title,
					detail: notice.body,
					section: entry.id
				}
			];
		})
	);

	const attention = $derived(
		platformAttention({
			nodes: overview.nodes,
			updates: overview.updates,
			available,
			ha: overview.ha,
			storage: overview.storage,
			setup,
			backups,
			notices,
			open
		})
	);
	const problems = $derived(attention.filter((item) => item.tone !== 'info').length);

	const toneLook = {
		danger: { icon: CircleXIcon, class: 'text-destructive', label: 'Problem' },
		warning: { icon: TriangleAlertIcon, class: 'text-warning', label: 'Warning' },
		info: { icon: InfoIcon, class: 'text-info', label: 'Pending' }
	} as const;

	// --- subsystems -----------------------------------------------------------------------------

	const cards = $derived.by(() => {
		const all: Array<{ id: SectionId; state: CardState | null }> = [
			{ id: 'nodes', state: overview.nodes && nodesCard(overview.nodes) },
			{ id: 'updates', state: overview.updates && updatesCard(overview.updates, available) },
			{
				id: 'high-availability',
				state: overview.ha && haCard(overview.ha, profileLabel[overview.ha.profile])
			},
			{ id: 'backups', state: setup && backupsCard(backups) },
			{ id: 'storage', state: overview.storage && storageCard(overview.storage) },
			{ id: 'notifications', state: setup && notificationsCard(setup) },
			{
				id: 'organisations',
				state: overview.organisations && organisationsCard(overview.organisations)
			}
		];
		return all.flatMap((card) =>
			card.state && open.has(card.id) ? [{ entry: section(card.id), state: card.state }] : []
		);
	});
</script>

<svelte:head>
	<title>Overview · Platform · Yoal</title>
</svelte:head>

<!-- One heading, like every section page: the install's name above, what the page shows below. -->
<div class="w-full max-w-5xl min-w-0 space-y-6">
	<SettingsHeader
		id="platform-overview"
		eyebrow={data.platform.hostname}
		title="Platform"
		description="This Yoal install at a glance: machines, updates, high availability and backups, and what needs doing next."
	/>

	<!-- Health first: problems and pending work, or a plain line saying there are none. -->
	{#if attention.length === 0}
		<div
			class="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-4 py-3 text-sm {checking
				? 'bg-muted/30'
				: 'border-success/25 bg-success/5'}"
			role="status"
		>
			{#if checking}
				<LoaderCircleIcon class="size-4 shrink-0 animate-spin text-muted-foreground" />
				<span class="font-medium">Nothing so far</span>
				<span class="text-muted-foreground">Some checks are still running…</span>
			{:else}
				<CircleCheckIcon class="size-4 shrink-0 text-success" />
				<span class="font-medium">Nothing needs attention</span>
				<span class="text-muted-foreground">
					No problem or pending work was found in anything you can see here.
				</span>
			{/if}
			{#if checkedLabel && !checking}
				<span class="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
					<time datetime={new Date(checkedAt ?? 0).toISOString()}>{checkedLabel}</time>
					<Button
						variant="ghost"
						size="icon-sm"
						onclick={recheck}
						disabled={rechecking}
						aria-label="Check again"
						title="Check again"
					>
						<RefreshCwIcon class={rechecking ? 'animate-spin' : ''} />
					</Button>
				</span>
			{/if}
		</div>
	{:else}
		<Panel
			title="Needs attention"
			icon={problems > 0 ? TriangleAlertIcon : InfoIcon}
			count={attention.length}
			description="{problems > 0
				? 'Problems first. Each one opens the section that fixes it.'
				: 'Nothing is broken; these are waiting on you.'}{checkedLabel && !checking
				? ` ${checkedLabel}.`
				: ''}"
			flush
		>
			<ul class="divide-y">
				{#each attention as item (item.id)}
					{@const look = toneLook[item.tone]}
					<li>
						<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved from the section registry, plus a query -->
						<a
							href={link(item.section, item.query)}
							class="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
						>
							<look.icon class="mt-0.5 size-4 shrink-0 {look.class}" aria-label={look.label} />
							<span class="min-w-0 flex-1">
								<span class="block text-sm font-medium">{item.title}</span>
								{#if item.detail}
									<span class="line-clamp-2 text-sm text-pretty text-muted-foreground">
										{item.detail}
									</span>
								{/if}
							</span>
							<span class="hidden shrink-0 text-xs text-muted-foreground sm:block">
								{section(item.section).label}
							</span>
							<ChevronRightIcon
								class="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
							/>
						</a>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					</li>
				{/each}
				{#if checking}
					<li class="flex items-center gap-3 px-4 py-2.5 text-xs text-muted-foreground">
						<LoaderCircleIcon class="size-4 shrink-0 animate-spin" />
						Some checks are still running…
					</li>
				{/if}
			</ul>
		</Panel>
	{/if}

	<!-- One card per subsystem this viewer may open. -->
	<section aria-labelledby="platform-subsystems" class="space-y-3">
		<h3 id="platform-subsystems" class="text-sm font-medium text-muted-foreground">At a glance</h3>
		<div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
			{#each cards as card (card.entry.id)}
				<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved from the section registry -->
				<a
					href={link(card.entry.id)}
					class="group rounded-xl outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
					data-yoal-target={`platform.card.${card.entry.id}`}
				>
					<Card.Root class="h-full gap-3 transition-colors group-hover:bg-muted/40">
						<Card.Header>
							<Card.Title class="flex items-center gap-2">
								<card.entry.icon class="size-4 text-muted-foreground" />
								{card.entry.label}
							</Card.Title>
							<Card.Action>
								<StatusBadge status={card.state.label} tone={card.state.tone} />
							</Card.Action>
						</Card.Header>
						<Card.Content class="flex-1 space-y-1">
							{#each card.state.lines as line, index (index)}
								<p class="text-sm text-pretty {index === 0 ? '' : 'text-muted-foreground'}">
									{line}
								</p>
							{/each}
						</Card.Content>
						<Card.Content
							class="flex items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground"
						>
							Open {card.entry.label}
							<ChevronRightIcon class="size-3.5 transition-transform group-hover:translate-x-0.5" />
						</Card.Content>
					</Card.Root>
				</a>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
			{/each}
		</div>
	</section>
</div>
