<script lang="ts">
	import BellIcon from '@lucide/svelte/icons/bell';
	import BellRingIcon from '@lucide/svelte/icons/bell-ring';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import SquareIcon from '@lucide/svelte/icons/square';
	import { isTerminalActivity, type ActivityView } from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import ActivityProgress from '#lib/inbox/ActivityProgress.svelte';
	import {
		activitySummary,
		ago,
		elapsed,
		remaining,
		sourceInfo,
		statusLabel,
		statusTone,
		toneClass
	} from '#lib/inbox/format.js';
	import { useNow } from '#lib/inbox/now.svelte.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { toast } from '#lib/inbox/toast.js';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import type { PageProps } from './$types';

	/** One job: live status, steps, the source's log, stop and notify-me (docs/NOTIFICATIONS.md §2.6). */
	let { data }: PageProps = $props();
	const now = useNow(1000);

	let live = $state<ActivityView | null>(null);
	const activity = $derived(live && live.id === data.activity.id ? live : data.activity);
	const running = $derived(!isTerminalActivity(activity.status));
	const tone = $derived(toneClass[statusTone[activity.status]]);
	const info = $derived(sourceInfo[activity.source]);

	$effect(() => inbox.watch(data.activity.id, (next) => (live = next)));

	let log = $state<{ lines: string[]; truncated: boolean } | null>(null);
	let logTimer: ReturnType<typeof setTimeout> | null = null;
	// Set when the page unmounts: a fetch already in flight must not re-arm the poll afterwards.
	let logStopped = false;
	async function loadLog() {
		if (!activity.hasLog || logStopped) return;
		try {
			const response = await fetch(`/api/v1/activities/${encodeURIComponent(activity.id)}/log`, {
				cache: 'no-store'
			});
			if (response.ok && !logStopped) log = await response.json();
		} catch {
			/* keep the last log */
		}
		if (logStopped) return;
		if (logTimer) clearTimeout(logTimer);
		if (!isTerminalActivity(activity.status)) logTimer = setTimeout(loadLog, 2000);
	}
	$effect(() => {
		logStopped = false;
		if (data.activity.hasLog) void loadLog();
		return () => {
			logStopped = true;
			if (logTimer) clearTimeout(logTimer);
			logTimer = null;
		};
	});

	let busy = $state(false);
	async function cancel() {
		busy = true;
		try {
			await inbox.cancel(activity.id);
			toast.info('Asked it to stop.', { record: false });
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not stop it.');
		} finally {
			busy = false;
		}
	}
	async function toggleFollow() {
		try {
			await inbox.follow(activity.id, !activity.following);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not change that.', {
				record: false
			});
		}
	}

	const facts = $derived(
		[
			{ label: 'Kind', value: info.label },
			activity.subject
				? { label: 'On', value: activity.subject.label ?? activity.subject.id, mono: true }
				: null,
			{
				label: 'Started by',
				value:
					activity.actor.name ?? (activity.actor.type === 'system' ? 'Yoal' : activity.actor.type)
			},
			{
				label: 'Started',
				value: `${new Date(activity.startedAt ?? activity.createdAt).toLocaleString()} (${ago(activity.startedAt ?? activity.createdAt, now.value)})`
			},
			activity.finishedAt
				? { label: 'Finished', value: new Date(activity.finishedAt).toLocaleString() }
				: null,
			{ label: running ? 'Running for' : 'Took', value: elapsed(activity, now.value), mono: true },
			running && activity.etaAt
				? { label: 'Estimate', value: remaining(activity.etaAt, now.value) ?? '' }
				: null,
			{ label: 'Reference', value: activity.sourceId, mono: true }
		].filter((fact): fact is { label: string; value: string; mono?: boolean } => fact !== null)
	);
</script>

<svelte:head>
	<title>{activity.title} · Activity · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader title={activity.title} eyebrow={info.label}>
		{#snippet meta()}
			<div class="flex flex-wrap items-center gap-2 text-sm">
				<Badge variant="outline" class="gap-1.5">
					<span
						class="size-1.5 rounded-full {tone.dot} {running ? 'animate-pulse' : ''}"
						aria-hidden="true"
					></span>
					{statusLabel[activity.status]}
				</Badge>
				<span class="text-muted-foreground">{activitySummary(activity, now.value)}</span>
			</div>
		{/snippet}
		{#if running}
			<Button variant="outline" size="sm" onclick={toggleFollow} aria-pressed={activity.following}>
				{#if activity.following}<BellRingIcon class="text-brand" />Following{:else}<BellIcon
					/>Notify me when done{/if}
			</Button>
		{/if}
		{#if running && activity.cancellable}
			<Button variant="outline" size="sm" onclick={cancel} disabled={busy}>
				<SquareIcon />
				Stop
			</Button>
		{/if}
		{#if activity.href}
			<Button size="sm" href={activity.href}>
				<ExternalLinkIcon />
				Open
			</Button>
		{/if}
	</PageHeader>

	{#if activity.error}
		<div
			class="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
			role="alert"
		>
			{activity.error}
		</div>
	{/if}

	<div class="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
		<div class="space-y-6">
			<Panel title="Progress">
				<div class="space-y-4">
					<ActivityProgress {activity} />
					{#if activity.progress}
						<p class="text-sm text-muted-foreground tabular-nums">
							{activity.progress.done} of {activity.progress.total} done{#if activity.progress.failed},
								<span class="text-destructive">{activity.progress.failed} failed</span>{/if}
						</p>
					{/if}
					{#if activity.message}
						<p class="text-sm">{activity.message}</p>
					{/if}
				</div>
			</Panel>

			{#if activity.hasLog}
				<Panel title="Log" flush>
					<pre
						class="max-h-[32rem] overflow-auto bg-muted/30 px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">{#if log && log.lines.length > 0}{#if log.truncated}…
							{/if}{log.lines.join('\n')}{:else}{running
								? 'Waiting for output…'
								: 'No log was kept.'}{/if}</pre>
				</Panel>
			{/if}
		</div>

		<Panel title="Details">
			<dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
				{#each facts as fact (fact.label)}
					<dt class="text-muted-foreground">{fact.label}</dt>
					<dd class="truncate {fact.mono ? 'font-mono text-xs leading-5' : ''}" title={fact.value}>
						{fact.value}
					</dd>
				{/each}
			</dl>
		</Panel>
	</div>
</div>
