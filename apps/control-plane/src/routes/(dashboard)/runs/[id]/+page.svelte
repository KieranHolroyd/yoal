<script lang="ts">
	import { invalidate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import SquareIcon from '@lucide/svelte/icons/square';
	import { isTerminalFlow, type FlowStepEvent } from '@yoal/contracts';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { statusLabel, statusTone, toneClass } from '#lib/inbox/format.js';
	import type { Tone } from '#lib/status.js';
	import { useNow } from '#lib/inbox/now.svelte.js';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import type { PageProps } from './$types';

	/**
	 * One flow run (docs/FLOWS.md, D466): where it stands, what it waits for and until when, its
	 * step timeline, and cancel or retry when the viewer may. An active run refreshes every few
	 * seconds.
	 */
	let { data }: PageProps = $props();
	const now = useNow(1000);
	const run = $derived(data.run);
	const active = $derived(!isTerminalFlow(run.status));
	const tone = $derived(toneClass[statusTone[run.status]]);

	$effect(() => {
		if (!active) return;
		const timer = setInterval(() => void invalidate('app:flow-run'), 3000);
		return () => clearInterval(timer);
	});

	/** "in 4m" / "4m ago" against the ticking clock. */
	function distance(iso: string): string {
		const ms = Date.parse(iso) - now.value;
		const abs = Math.abs(ms);
		const minutes = Math.round(abs / 60_000);
		const text =
			abs < 60_000
				? `${Math.max(1, Math.round(abs / 1000))}s`
				: minutes < 120
					? `${minutes}m`
					: minutes < 48 * 60
						? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
						: `${Math.round(minutes / 1440)}d`;
		return ms >= 0 ? `in ${text}` : `${text} ago`;
	}

	/** One line on why the run is where it is: the question people ask is "is it stuck?". */
	const explanation = $derived.by(() => {
		if (run.cancelRequested && active)
			return 'A cancel was requested; it takes effect when the current step allows it.';
		switch (run.status) {
			case 'waiting':
				if (!run.waitDeadline) return `Waiting for ${run.waitingFor}, with no deadline.`;
				return Date.parse(run.waitDeadline) <= now.value
					? `Waiting for ${run.waitingFor}; the wait ran out ${distance(run.waitDeadline)} and is about to time out.`
					: `Waiting for ${run.waitingFor}, usually a node reporting back. It times out ${distance(run.waitDeadline)} if nothing arrives.`;
			case 'queued':
				return run.wakeAt && Date.parse(run.wakeAt) > now.value
					? `Step ${run.step} hit an error and retries ${distance(run.wakeAt)} (attempt ${run.attempt + 1}).`
					: `Queued to enter step ${run.step}.`;
			case 'running':
				return `Step ${run.step} is running.`;
			case 'succeeded':
				return `Finished ${run.finishedAt ? distance(run.finishedAt) : ''}.`;
			case 'failed':
				return `Failed in step ${run.step}.`;
			case 'cancelled':
				return `Cancelled in step ${run.step}.`;
		}
		return '';
	});

	const eventTone: Partial<Record<FlowStepEvent, Tone>> = {
		started: 'info',
		wait: 'warning',
		signal: 'info',
		timeout: 'warning',
		retry: 'warning',
		resumed: 'warning',
		'cancel-requested': 'warning',
		'cancel-refused': 'danger',
		succeeded: 'success',
		failed: 'danger',
		cancelled: 'neutral'
	};
	const eventLabel: Record<FlowStepEvent, string> = {
		started: 'Started',
		next: 'Entered step',
		wait: 'Waiting',
		signal: 'Signal received',
		timeout: 'Timed out',
		retry: 'Retrying',
		resumed: 'Resumed',
		'cancel-requested': 'Cancel requested',
		'cancel-refused': 'Cancel refused',
		succeeded: 'Succeeded',
		failed: 'Failed',
		cancelled: 'Cancelled'
	};

	const steps = $derived([...(run.steps ?? [])].reverse());

	function cancel() {
		askConfirm({
			title: `Cancel this ${run.title.toLowerCase()}?`,
			description:
				'The run compensates before it stops (a database move is aborted and its apps restart where they were). Past its point of no return a cancel is refused, and the run finishes or rolls back by itself.',
			confirmLabel: 'Cancel run',
			tone: 'danger',
			action: '?/cancel'
		});
	}

	let retrying = $state(false);
	async function retry() {
		retrying = true;
		try {
			await runAction('?/retry');
		} finally {
			retrying = false;
		}
	}

	type Fact = { label: string; value: string; mono?: boolean; href?: string | null };
	const facts = $derived(
		(
			[
				{ label: 'Kind', value: run.kind, mono: true },
				run.subject
					? {
							label: 'On',
							value: `${run.subject.kind} ${data.subject.label ?? run.subject.id}`,
							href: data.subject.href
						}
					: null,
				{ label: 'Step', value: run.step, mono: true },
				run.attempt > 0 ? { label: 'Failed attempts', value: String(run.attempt) } : null,
				run.waitingFor ? { label: 'Waiting for', value: run.waitingFor, mono: true } : null,
				run.waitDeadline
					? {
							label: 'Wait ends',
							value: `${formatDateTime(run.waitDeadline)} (${distance(run.waitDeadline)})`
						}
					: null,
				run.wakeAt && active
					? {
							label: 'Next attempt',
							value: `${formatDateTime(run.wakeAt)} (${distance(run.wakeAt)})`
						}
					: null,
				run.deadlineAt
					? {
							label: 'Run deadline',
							value: `${formatDateTime(run.deadlineAt)} (${distance(run.deadlineAt)})`
						}
					: null,
				{ label: 'Started by', value: run.createdBy ?? 'Yoal', mono: Boolean(run.createdBy) },
				{
					label: 'Started',
					value: `${formatDateTime(run.createdAt)} (${formatRelative(run.createdAt)})`
				},
				{ label: 'Updated', value: formatDateTime(run.updatedAt) },
				run.finishedAt ? { label: 'Finished', value: formatDateTime(run.finishedAt) } : null,
				{ label: 'Reference', value: run.id, mono: true }
			] as Array<Fact | null>
		).filter((fact): fact is Fact => fact !== null)
	);
</script>

<svelte:head>
	<title>{run.title} · Runs · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader title={run.title} eyebrow="Run">
		{#snippet meta()}
			<div class="flex flex-wrap items-center gap-2 text-sm">
				<Badge variant="outline" class="gap-1.5">
					<span
						class="size-1.5 rounded-full {tone.dot} {run.status === 'running'
							? 'animate-pulse'
							: ''}"
						aria-hidden="true"
					></span>
					{statusLabel[run.status]}
				</Badge>
				<span class="text-muted-foreground">{explanation}</span>
			</div>
		{/snippet}
		{#if data.actions.cancel}
			<Button variant="outline" size="sm" onclick={cancel}>
				<SquareIcon />
				Cancel run
			</Button>
		{/if}
		{#if data.actions.retry}
			<Button variant="outline" size="sm" onclick={retry} disabled={retrying}>
				<RotateCcwIcon />
				{retrying ? 'Starting…' : 'Retry'}
			</Button>
		{/if}
		{#if data.subject.href}
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- a dashboard path built by core.flows -->
			<Button size="sm" href={data.subject.href}>
				<ExternalLinkIcon />
				Open {run.subject?.kind ?? ''}
			</Button>
		{/if}
	</PageHeader>

	{#if run.error}
		<Notice tone="danger" title="Error">{run.error}</Notice>
	{/if}

	<div class="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
		<Panel
			title="Timeline"
			description="Every transition, newest first. A step is written down before the next one starts."
			count={steps.length}
			flush
		>
			{#if steps.length === 0}
				<p class="px-4 py-6 text-sm text-muted-foreground">No steps recorded yet.</p>
			{:else}
				<ol class="divide-y">
					{#each steps as entry (entry.seq)}
						{@const dot = toneClass[eventTone[entry.event] ?? 'neutral'].dot}
						<li class="flex gap-3 px-4 py-3">
							<span class="mt-1.5 size-2 shrink-0 rounded-full {dot}" aria-hidden="true"></span>
							<div class="min-w-0 flex-1">
								<div class="flex flex-wrap items-baseline gap-x-2">
									<span class="text-sm font-medium">{eventLabel[entry.event] ?? entry.event}</span>
									<span class="font-mono text-xs text-muted-foreground">{entry.step}</span>
									{#if entry.attempt > 0}
										<span class="text-xs text-muted-foreground">attempt {entry.attempt + 1}</span>
									{/if}
									<span
										class="ml-auto text-xs text-muted-foreground tabular-nums"
										title={formatDateTime(entry.at)}>{formatRelative(entry.at)}</span
									>
								</div>
								{#if entry.detail}
									<p class="mt-0.5 text-sm break-words text-muted-foreground">{entry.detail}</p>
								{/if}
							</div>
						</li>
					{/each}
				</ol>
			{/if}
		</Panel>

		<Panel title="Details">
			<dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
				{#each facts as fact (fact.label)}
					<dt class="text-muted-foreground">{fact.label}</dt>
					<dd class="truncate {fact.mono ? 'font-mono text-xs leading-5' : ''}" title={fact.value}>
						{#if fact.href}
							<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- a dashboard path built by core.flows -->
							<a href={fact.href} class="underline-offset-4 hover:underline">{fact.value}</a>
						{:else}
							{fact.value}
						{/if}
					</dd>
				{/each}
			</dl>
			{#if run.detail}
				<p class="mt-4 border-t pt-3 text-sm text-muted-foreground">{run.detail}</p>
			{/if}
		</Panel>
	</div>

	<p class="text-xs text-muted-foreground">
		<a href={resolve('/(dashboard)/runs')} class="underline-offset-4 hover:underline">All runs</a>
	</p>
</div>
