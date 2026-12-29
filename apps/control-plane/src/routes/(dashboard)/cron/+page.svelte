<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import CalendarClockIcon from '@lucide/svelte/icons/calendar-clock';
	import ListIcon from '@lucide/svelte/icons/list';
	import PauseIcon from '@lucide/svelte/icons/pause';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SearchIcon from '@lucide/svelte/icons/search';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import TimerIcon from '@lucide/svelte/icons/timer';
	import { toast } from '#lib/inbox/toast.js';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import { errorText } from '#lib/query.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import { formatDateTime, formatRelative } from '../_lib/format.js';
	import PageHeader from '../_lib/PageHeader.svelte';
	import RowMenu from '../_lib/RowMenu.svelte';
	import {
		OVERVIEW_KIND,
		RUN_STATUS,
		SCHEDULE_STATUS,
		TARGET_LABEL,
		formatUntil,
		runNow,
		setPaused
	} from './_lib/cron-api.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	let query = $state('');
	let matched = $state(0);
	const allView = $derived(data.view === 'all');

	type Row = PageProps['data']['schedules'][number];
	type OverviewRow = PageProps['data']['overview'][number];

	const columns: DataColumn<Row>[] = [
		{ id: 'name', header: 'Schedule', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{
			id: 'target',
			header: 'Target',
			value: (row) => `${row.targetType} ${row.targetLabel}`,
			cell: targetCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'schedule',
			header: 'When',
			value: (row) => row.schedule,
			cell: whenCell,
			class: 'hidden lg:table-cell'
		},
		{ id: 'status', header: 'Status', value: (row) => row.status, cell: statusCell },
		{
			id: 'next',
			header: 'Next run',
			value: (row) => row.nextRunAt ?? '9999',
			searchable: false,
			cell: nextCell,
			class: 'hidden font-mono text-xs sm:table-cell'
		},
		{
			id: 'last',
			header: 'Last run',
			value: (row) => row.lastRun?.createdAt ?? '',
			searchable: false,
			descFirst: true,
			cell: lastCell,
			class: 'hidden xl:table-cell'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];

	const overviewColumns: DataColumn<OverviewRow>[] = [
		{ id: 'kind', header: 'Kind', value: (row) => row.kind, cell: kindCell, class: 'pl-4' },
		{
			id: 'name',
			header: 'Name',
			value: (row) => `${row.name} ${row.owner ?? ''}`,
			cell: overviewNameCell
		},
		{
			id: 'schedule',
			header: 'When',
			value: (row) => row.schedule,
			cell: overviewWhenCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'next',
			header: 'Next run',
			value: (row) => row.nextRunAt ?? '9999',
			searchable: false,
			cell: overviewNextCell,
			class: 'font-mono text-xs'
		},
		{
			id: 'detail',
			header: 'Does',
			value: (row) => row.detail,
			cell: detailCell,
			class: 'hidden lg:table-cell'
		},
		{ id: 'open', header: '', srHeader: 'Open', cell: openCell, class: 'w-0 pr-4' }
	];

	function setView(value: string) {
		const href = resolve('/(dashboard)/cron');
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route, only `?view` changes
		void goto(value === 'all' ? `${href}?view=all` : href);
	}

	async function act(work: () => Promise<unknown>, success: string) {
		try {
			await work();
			toast.success(success);
		} catch (error) {
			toast.error(errorText(error));
		} finally {
			await invalidateAll();
		}
	}
</script>

<svelte:head>
	<title>{allView ? 'All schedules' : 'Scheduled jobs'} · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.cron"
		eyebrow="Apps"
		title="Scheduled jobs"
		description="Call a URL, a database function, a queue, a function, an app endpoint or a job on a timetable. Every call is a run you can inspect, with retries and alerts."
	>
		{#if data.can.create && data.enabled}
			<Button href={resolve('/(dashboard)/cron/new')}>
				<PlusIcon />
				New schedule
			</Button>
		{/if}
	</PageHeader>

	{#if !data.enabled}
		<Notice tone="warning" title="Cron is switched off">
			Set <code class="font-mono">YOAL_FEATURE_CRON=1</code> to create and run schedules. Existing schedules
			are kept but do not run.
		</Notice>
	{/if}

	{#if data.denied}
		<EmptyState
			icon={ShieldAlertIcon}
			title="Cron schedules are not visible"
			description="This account does not have the cron:read permission."
		/>
	{:else}
		<Tabs.Root value={data.view} onValueChange={setView}>
			<Tabs.List variant="line" class="w-full justify-start border-b" aria-label="Schedule lists">
				<Tabs.Trigger value="schedules" class="flex-none">
					<TimerIcon />
					Schedules
					<span class="font-mono text-xs text-muted-foreground">{data.schedules.length}</span>
				</Tabs.Trigger>
				<Tabs.Trigger value="all" class="flex-none">
					<ListIcon />
					All schedules
				</Tabs.Trigger>
			</Tabs.List>
		</Tabs.Root>

		{#if allView}
			{#if data.overview.length === 0}
				<EmptyState
					icon={CalendarClockIcon}
					title="Nothing runs on a timetable yet"
					description="Cron schedules, job schedules, function crons, pipeline schedules and database backups all show up here."
				/>
			{:else}
				{@render search('Search all schedules')}
				<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
					<DataTable
						label="All schedules"
						rows={data.overview}
						columns={overviewColumns}
						rowId={(row) => `${row.kind}:${row.owner ?? ''}:${row.name}:${row.schedule}`}
						search={query.trim()}
						sort={{ id: 'next', desc: false }}
						onmatch={(count) => (matched = count)}
					/>
				</div>
			{/if}
		{:else if data.schedules.length === 0}
			<EmptyState
				icon={TimerIcon}
				title="No cron schedules yet"
				description="Ping an endpoint every five minutes, call a database function nightly or drop a message on a queue each hour. Runs, retries and failures are kept for each schedule."
			>
				{#if data.can.create && data.enabled}
					<Button href={resolve('/(dashboard)/cron/new')}><PlusIcon />Create schedule</Button>
				{/if}
			</EmptyState>
		{:else}
			{@render search('Search schedules')}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="Cron schedules"
					rows={data.schedules}
					{columns}
					rowId={(row) => row.id}
					search={query.trim()}
					sort={{ id: 'name', desc: false }}
					onmatch={(count) => (matched = count)}
				/>
			</div>
		{/if}
	{/if}
</div>

{#snippet search(label: string)}
	<div class="flex flex-wrap items-center justify-between gap-3">
		<InputGroup.Root class="max-w-xs bg-card">
			<InputGroup.Input placeholder={label} bind:value={query} aria-label={label} />
			<InputGroup.Addon><SearchIcon /></InputGroup.Addon>
			{#if query}
				<InputGroup.Addon align="inline-end">
					<InputGroup.Text class="font-mono text-xs">{matched}</InputGroup.Text>
				</InputGroup.Addon>
			{/if}
		</InputGroup.Root>
	</div>
{/snippet}

{#snippet nameCell(item: Row)}
	<div class="flex items-center gap-3">
		<span
			class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
		>
			<TimerIcon class="size-4" />
		</span>
		<div class="min-w-0">
			<a
				href={resolve('/(dashboard)/cron/[name]', { name: item.name })}
				class="font-mono text-sm font-medium underline-offset-4 group-hover:underline"
				>{item.name}</a
			>
			{#if item.description}
				<p class="max-w-xs truncate text-xs text-muted-foreground">{item.description}</p>
			{/if}
		</div>
	</div>
{/snippet}

{#snippet targetCell(item: Row)}
	<div class="flex min-w-0 items-center gap-2">
		<Badge variant="outline" class="shrink-0 font-normal">{TARGET_LABEL[item.targetType]}</Badge>
		<span class="max-w-72 truncate font-mono text-xs text-muted-foreground" title={item.targetLabel}
			>{item.targetLabel}</span
		>
	</div>
{/snippet}

{#snippet whenCell(item: Row)}
	<span class="font-mono text-xs">{item.schedule}</span>
	{#if item.timezone !== 'UTC'}<span class="text-xs text-muted-foreground">
			· {item.timezone}</span
		>{/if}
{/snippet}

{#snippet statusCell(item: Row)}
	{@const status = SCHEDULE_STATUS[item.status]}
	{#if item.pausedReason || (item.status === 'failing' && item.lastRun?.error)}
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<span {...props}><Badge variant={status.variant}>{status.label}</Badge></span>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content class="max-w-xs">
				{item.pausedReason ??
					`${item.consecutiveFailures} failed in a row. ${item.lastRun?.error ?? ''}`}
			</Tooltip.Content>
		</Tooltip.Root>
	{:else}
		<Badge variant={status.variant}>{status.label}</Badge>
	{/if}
{/snippet}

{#snippet nextCell(item: Row)}
	{#if item.nextRunAt}
		<time datetime={item.nextRunAt} title={formatDateTime(item.nextRunAt)}
			>{formatUntil(item.nextRunAt)}</time
		>
	{:else}
		<span class="text-muted-foreground">—</span>
	{/if}
{/snippet}

{#snippet lastCell(item: Row)}
	{#if item.lastRun}
		{@const status = RUN_STATUS[item.lastRun.status]}
		<div class="flex items-center gap-2">
			<Badge variant={status.variant}>{status.label}</Badge>
			{#if item.lastRun.statusCode !== null}
				<span class="font-mono text-xs text-muted-foreground">{item.lastRun.statusCode}</span>
			{/if}
			<time
				class="text-xs text-muted-foreground"
				datetime={item.lastRun.createdAt}
				title={formatDateTime(item.lastRun.createdAt)}
				>{formatRelative(item.lastRun.createdAt)}</time
			>
		</div>
	{:else}
		<span class="text-xs text-muted-foreground">Not run yet</span>
	{/if}
{/snippet}

{#snippet actionsCell(item: Row)}
	<RowMenu label="Actions for {item.name}">
		{#if data.can.update && data.enabled}
			<DropdownMenu.Item onSelect={() => void act(() => runNow(item.name), `Started ${item.name}`)}>
				<PlayIcon />Run now
			</DropdownMenu.Item>
			{#if item.enabled}
				<DropdownMenu.Item
					onSelect={() => void act(() => setPaused(item.name, true), `Paused ${item.name}`)}
				>
					<PauseIcon />Pause
				</DropdownMenu.Item>
			{:else}
				<DropdownMenu.Item
					onSelect={() => void act(() => setPaused(item.name, false), `Resumed ${item.name}`)}
				>
					<PlayIcon />Resume
				</DropdownMenu.Item>
			{/if}
			<DropdownMenu.Item
				onSelect={() => goto(resolve('/(dashboard)/cron/[name]/edit', { name: item.name }))}
			>
				<PencilIcon />Edit
			</DropdownMenu.Item>
			<DropdownMenu.Separator />
		{/if}
		<DropdownMenu.Item
			onSelect={() => goto(resolve('/(dashboard)/cron/[name]', { name: item.name }))}
		>
			<ArrowRightIcon />Open schedule
		</DropdownMenu.Item>
	</RowMenu>
{/snippet}

{#snippet kindCell(item: OverviewRow)}
	{@const kind = OVERVIEW_KIND[item.kind]}
	<Badge variant={kind.variant}>{kind.label}</Badge>
{/snippet}

{#snippet overviewNameCell(item: OverviewRow)}
	<div class="min-w-0">
		<p class="font-mono text-sm font-medium">{item.name}</p>
		{#if item.owner && item.owner !== item.name}
			<p class="text-xs text-muted-foreground">{item.owner}</p>
		{/if}
	</div>
{/snippet}

{#snippet overviewWhenCell(item: OverviewRow)}
	<span class="font-mono text-xs">{item.schedule}</span>
	<span class="text-xs text-muted-foreground"> · {item.timezone}</span>
	{#if !item.enabled}<Badge variant="warning" class="ml-2">Paused</Badge>{/if}
{/snippet}

{#snippet overviewNextCell(item: OverviewRow)}
	{#if item.nextRunAt}
		<time datetime={item.nextRunAt} title={formatDateTime(item.nextRunAt)}
			>{formatUntil(item.nextRunAt)}</time
		>
	{:else}
		<span class="text-muted-foreground">—</span>
	{/if}
{/snippet}

{#snippet detailCell(item: OverviewRow)}
	<span class="max-w-72 truncate font-mono text-xs text-muted-foreground" title={item.detail}
		>{item.detail}</span
	>
{/snippet}

{#snippet openCell(item: OverviewRow)}
	{#if item.href}
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- server-built dashboard path -->
		<Button variant="ghost" size="sm" href={item.href}>Open<ArrowRightIcon /></Button>
	{/if}
{/snippet}
