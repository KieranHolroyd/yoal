<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { createQuery, useQueryClient } from '@tanstack/svelte-query';
	import { toast } from '#lib/inbox/toast.js';
	import type { CronRunView } from '@yoal/contracts';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
	import HistoryIcon from '@lucide/svelte/icons/history';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PauseIcon from '@lucide/svelte/icons/pause';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlayIcon from '@lucide/svelte/icons/play';
	import SquareIcon from '@lucide/svelte/icons/square';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { errorText } from '#lib/query.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import ConfirmDialog, { confirmAction } from '../../dashboards/_lib/ConfirmDialog.svelte';
	import {
		RUN_STATUS,
		SCHEDULE_STATUS,
		TARGET_LABEL,
		TRIGGER_LABEL,
		cancelRun,
		cronKeys,
		deleteSchedule,
		formatMs,
		formatUntil,
		getRun,
		listRuns,
		prettyResult,
		rotateSecret,
		runActive,
		runNow,
		setPaused,
		testNow
	} from '../_lib/cron-api.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const schedule = $derived(data.schedule);
	const queryClient = useQueryClient();
	const runs = createQuery(() => ({
		queryKey: cronKeys.runs(data.schedule.name),
		queryFn: ({ signal }) => listRuns(data.schedule.name, signal),
		initialData: data.runs,
		// Poll quickly while something is queued or running, slowly otherwise.
		refetchInterval: (query) =>
			(query.state.data ?? []).some((run) => runActive(run.status)) ? 2_000 : 30_000
	}));
	const history = $derived(runs.data ?? data.runs);

	// The header (status, next run, failures) comes from the page load; refresh it as runs settle.
	let wasActive = false;
	$effect(() => {
		const active = history.some((run) => runActive(run.status));
		if (wasActive && !active) void invalidateAll();
		wasActive = active;
	});

	let expanded = $state<string | null>(null);
	let testing = $state(false);
	let testRun = $state<CronRunView | null>(null);
	let secret = $state<string | null>(null);

	const canAct = $derived(data.can.update && data.enabled);

	const refresh = async () => {
		await queryClient.invalidateQueries({ queryKey: cronKeys.runs(data.schedule.name) });
		await invalidateAll();
	};

	async function act(work: () => Promise<unknown>, success: string) {
		try {
			await work();
			toast.success(success);
		} catch (error) {
			toast.error(errorText(error));
		} finally {
			await refresh();
		}
	}

	async function test() {
		testing = true;
		testRun = null;
		try {
			let run = await testNow(schedule.name);
			// Hold for the result (the server waits up to 25 s per request), then show it inline.
			for (let round = 0; round < 3 && runActive(run.status); round += 1)
				run = await getRun(run.id, 20);
			testRun = run;
		} catch (error) {
			toast.error(errorText(error));
		} finally {
			testing = false;
			await queryClient.invalidateQueries({ queryKey: cronKeys.runs(data.schedule.name) });
		}
	}

	function remove() {
		confirmAction({
			title: `Delete ${schedule.name}?`,
			description:
				'The schedule and its run history are removed. An HTTP request in flight is aborted.',
			confirmLabel: 'Delete schedule',
			tone: 'danger',
			run: async () => {
				await deleteSchedule(schedule.name);
				toast.success(`Deleted ${schedule.name}`);
				await goto(resolve('/(dashboard)/cron'));
			}
		});
	}

	function rotate() {
		confirmAction({
			title: 'Rotate the signing secret?',
			description:
				'Requests are signed with the new secret from the next run. Update the receiver to accept it.',
			confirmLabel: 'Rotate secret',
			run: async () => {
				const updated = await rotateSecret(schedule.name);
				secret = updated.signingSecret ?? null;
			}
		});
	}

	function cancel(run: CronRunView) {
		confirmAction({
			title: 'Cancel this run?',
			description:
				run.status === 'queued'
					? 'It has not started yet; it is cancelled now.'
					: 'An HTTP request is aborted. A call already running on a node finishes, and its result is ignored.',
			confirmLabel: 'Cancel run',
			tone: 'danger',
			run: async () => {
				await cancelRun(run.id);
				await refresh();
			}
		});
	}

	const runAsLabel = $derived(
		schedule.runAs.kind === 'serviceAccount'
			? `service account ${schedule.runAs.name ?? schedule.runAs.id}`
			: (schedule.runAs.name ?? schedule.runAs.id)
	);
</script>

<svelte:head>
	<title>{schedule.name} · Scheduled jobs · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		eyebrow="Scheduled jobs"
		title={schedule.name}
		description={schedule.description ?? undefined}
	>
		{#snippet meta()}
			<div class="flex flex-wrap items-center gap-2 pt-1 text-sm">
				<Badge variant={SCHEDULE_STATUS[schedule.status].variant}
					>{SCHEDULE_STATUS[schedule.status].label}</Badge
				>
				<Badge variant="outline" class="font-normal">{TARGET_LABEL[schedule.targetType]}</Badge>
				<span class="font-mono text-xs text-muted-foreground">{schedule.targetLabel}</span>
			</div>
		{/snippet}
		{#if canAct}
			<Button
				variant="outline"
				onclick={() => void act(() => runNow(schedule.name), `Started ${schedule.name}`)}
			>
				<PlayIcon />Run now
			</Button>
			<Button variant="outline" onclick={() => void test()} disabled={testing}>
				{#if testing}<Spinner />{:else}<FlaskConicalIcon />{/if}Test
			</Button>
			{#if schedule.enabled}
				<Button
					variant="outline"
					onclick={() => void act(() => setPaused(schedule.name, true), `Paused ${schedule.name}`)}
				>
					<PauseIcon />Pause
				</Button>
			{:else}
				<Button
					variant="outline"
					onclick={() =>
						void act(() => setPaused(schedule.name, false), `Resumed ${schedule.name}`)}
				>
					<PlayIcon />Resume
				</Button>
			{/if}
			<Button
				variant="outline"
				href={resolve('/(dashboard)/cron/[name]/edit', { name: schedule.name })}
			>
				<PencilIcon />Edit
			</Button>
			{#if schedule.signed}
				<Button variant="outline" onclick={rotate}><KeyRoundIcon />Rotate secret</Button>
			{/if}
		{/if}
		{#if data.can.delete}
			<Button variant="outline" class="text-destructive" onclick={remove}
				><TrashIcon />Delete</Button
			>
		{/if}
	</PageHeader>

	{#if schedule.pausedReason && schedule.status === 'paused'}
		<Notice tone="warning" title="Paused">{schedule.pausedReason}</Notice>
	{:else if schedule.status === 'failing'}
		<Notice
			tone="danger"
			title="{schedule.consecutiveFailures} failed {schedule.consecutiveFailures === 1
				? 'run'
				: 'runs in a row'}"
		>
			{schedule.lastRun?.error ?? 'The last run failed.'}
			{#if schedule.pauseAfterFailures}It pauses itself after {schedule.pauseAfterFailures}.{/if}
		</Notice>
	{/if}

	<div class="grid gap-4 md:grid-cols-4">
		{@render fact('Schedule', `${schedule.schedule}`, schedule.timezone)}
		{@render fact(
			'Next run',
			schedule.nextRunAt ? formatUntil(schedule.nextRunAt) : '—',
			schedule.nextRunAt
				? formatDateTime(schedule.nextRunAt)
				: schedule.enabled
					? 'never again'
					: 'paused'
		)}
		{@render fact(
			'Runs as',
			runAsLabel,
			schedule.runAs.kind === 'serviceAccount'
				? 'service account'
				: 'its creator’s access, checked each run'
		)}
		{@render fact(
			'Policy',
			`${schedule.timeoutSeconds} s · ${schedule.maxRetries} ${schedule.maxRetries === 1 ? 'retry' : 'retries'}`,
			`${schedule.concurrency === 'forbid' ? 'skip overlaps' : schedule.concurrency === 'allow' ? 'overlaps allowed' : 'newest replaces'} · ${schedule.catchUp === 'skip' ? 'skip late runs' : 'catch up once'}`
		)}
	</div>

	{#if testing || testRun}
		<Card.Root>
			<Card.Header>
				<Card.Title class="flex items-center gap-2"
					><FlaskConicalIcon class="size-4" />Test run</Card.Title
				>
				<Card.Description
					>Ran once, now. Test runs never count towards quotas, failures or auto-pause.</Card.Description
				>
			</Card.Header>
			<Card.Content>
				{#if testing}
					<p class="flex items-center gap-2 text-sm text-muted-foreground">
						<Spinner />Waiting for the result…
					</p>
				{:else if testRun}
					<div class="space-y-3">
						<div class="flex flex-wrap items-center gap-2 text-sm">
							<Badge variant={RUN_STATUS[testRun.status].variant}
								>{RUN_STATUS[testRun.status].label}</Badge
							>
							{#if testRun.statusCode !== null}<span class="font-mono"
									>HTTP {testRun.statusCode}</span
								>{/if}
							<span class="text-muted-foreground">{formatMs(testRun.durationMs)}</span>
						</div>
						{#if testRun.error}<p class="text-sm text-destructive">{testRun.error}</p>{/if}
						{#if testRun.result !== null}
							<pre
								class="max-h-80 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">{prettyResult(
									testRun.result
								)}</pre>
						{/if}
					</div>
				{/if}
			</Card.Content>
		</Card.Root>
	{/if}

	<Panel
		title="Runs"
		icon={HistoryIcon}
		count={history.length}
		flush
		description="Newest first; each schedule keeps its last 100 finished runs."
	>
		{#if history.length === 0}
			<EmptyState
				icon={HistoryIcon}
				title="No runs yet"
				description="Runs appear here when the schedule fires, or when you run or test it."
			/>
		{:else}
			<Table.Root>
				<Table.Header class="bg-muted/45">
					<Table.Row>
						<Table.Head class="w-0 pl-4"><span class="sr-only">Expand</span></Table.Head>
						<Table.Head>Status</Table.Head>
						<Table.Head class="hidden sm:table-cell">Trigger</Table.Head>
						<Table.Head class="hidden md:table-cell">Scheduled for</Table.Head>
						<Table.Head class="hidden md:table-cell">HTTP</Table.Head>
						<Table.Head class="hidden md:table-cell">Duration</Table.Head>
						<Table.Head>Error</Table.Head>
						<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each history as run (run.id)}
						{@const open = expanded === run.id}
						{@const status = RUN_STATUS[run.status]}
						<Table.Row class="cursor-pointer" onclick={() => (expanded = open ? null : run.id)}>
							<Table.Cell class="pl-4">
								<Button
									variant="ghost"
									size="icon-sm"
									aria-expanded={open}
									aria-label={open ? 'Hide details' : 'Show details'}
								>
									{#if open}<ChevronDownIcon />{:else}<ChevronRightIcon />{/if}
								</Button>
							</Table.Cell>
							<Table.Cell>
								<div class="flex items-center gap-2">
									<Badge variant={status.variant}
										>{#if runActive(run.status)}<Spinner class="size-3" />{/if}{status.label}</Badge
									>
								</div>
							</Table.Cell>
							<Table.Cell class="hidden text-sm sm:table-cell">
								{TRIGGER_LABEL[run.trigger]}{#if run.attempt > 1}<span
										class="text-muted-foreground"
									>
										· attempt {run.attempt}</span
									>{/if}
							</Table.Cell>
							<Table.Cell class="hidden font-mono text-xs md:table-cell">
								<time datetime={run.scheduledFor} title={formatDateTime(run.scheduledFor)}
									>{formatRelative(run.scheduledFor)}</time
								>
							</Table.Cell>
							<Table.Cell class="hidden font-mono text-xs md:table-cell"
								>{run.statusCode ?? '—'}</Table.Cell
							>
							<Table.Cell class="hidden font-mono text-xs md:table-cell"
								>{formatMs(run.durationMs)}</Table.Cell
							>
							<Table.Cell
								class="max-w-sm truncate text-xs text-muted-foreground"
								title={run.error ?? undefined}>{run.error ?? ''}</Table.Cell
							>
							<Table.Cell class="pr-4">
								{#if canAct && runActive(run.status)}
									<Button
										variant="ghost"
										size="sm"
										onclick={(event: MouseEvent) => {
											event.stopPropagation();
											cancel(run);
										}}><SquareIcon />Cancel</Button
									>
								{/if}
							</Table.Cell>
						</Table.Row>
						{#if open}
							<Table.Row class="bg-muted/20 hover:bg-muted/20">
								<Table.Cell colspan={8} class="px-4 py-3">
									<dl class="mb-3 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
										<div>
											<dt class="inline text-muted-foreground">Run</dt>
											<dd class="inline font-mono">{run.id}</dd>
										</div>
										<div>
											<dt class="inline text-muted-foreground">Started</dt>
											<dd class="inline">{formatDateTime(run.startedAt)}</dd>
										</div>
										<div>
											<dt class="inline text-muted-foreground">Finished</dt>
											<dd class="inline">{formatDateTime(run.finishedAt)}</dd>
										</div>
										{#if run.nodeTaskId}<div>
												<dt class="inline text-muted-foreground">Node task</dt>
												<dd class="inline font-mono">{run.nodeTaskId}</dd>
											</div>{/if}
										{#if run.jobRunId}<div>
												<dt class="inline text-muted-foreground">Job run</dt>
												<dd class="inline font-mono">{run.jobRunId}</dd>
											</div>{/if}
									</dl>
									{#if run.error}<p class="mb-2 text-sm whitespace-pre-wrap text-destructive">
											{run.error}
										</p>{/if}
									{#if run.result !== null}
										<pre
											class="max-h-96 overflow-auto rounded-md border bg-background p-3 font-mono text-xs whitespace-pre-wrap">{prettyResult(
												run.result
											)}</pre>
									{:else if !runActive(run.status)}
										<p class="text-xs text-muted-foreground">
											{schedule.storeResponse
												? 'No response was stored for this run.'
												: 'Responses are not kept for this schedule.'}
										</p>
									{/if}
								</Table.Cell>
							</Table.Row>
						{/if}
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</Panel>
</div>

<ConfirmDialog />

<Dialog.Root open={secret !== null} onOpenChange={(open) => !open && (secret = null)}>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>New signing secret</Dialog.Title>
			<Dialog.Description
				>Shown once. Requests are signed with it from the next run.</Dialog.Description
			>
		</Dialog.Header>
		<div class="flex items-center gap-2 rounded-md border bg-muted/40 p-2">
			<code class="min-w-0 flex-1 truncate font-mono text-sm">{secret}</code>
			<CopyButton value={secret ?? ''} label="Copy secret" />
		</div>
		<Dialog.Footer>
			<Button onclick={() => (secret = null)}>I've copied it</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

{#snippet fact(label: string, value: string, hint: string)}
	<div class="rounded-xl border bg-card p-4 shadow-xs">
		<p class="text-xs text-muted-foreground">{label}</p>
		<p class="mt-1 truncate font-mono text-sm font-medium" title={value}>{value}</p>
		<p class="mt-0.5 truncate text-xs text-muted-foreground" title={hint}>{hint}</p>
	</div>
{/snippet}
