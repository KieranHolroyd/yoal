<script lang="ts">
	import { enhance, type SubmitFunction } from '$app/forms';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import PlayIcon from '@lucide/svelte/icons/play';
	import WorkflowIcon from '@lucide/svelte/icons/workflow';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { statusLabel, statusTone, toneClass } from '#lib/inbox/format.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import { formatDateTime, formatRelative } from '../_lib/format.js';
	import PageHeader from '../_lib/PageHeader.svelte';
	import PageTabs from '../_lib/PageTabs.svelte';
	import Panel from '../_lib/Panel.svelte';
	import { activityTabs } from '../activity/_tabs.js';
	import type { PageProps } from './$types';

	/**
	 * Flow runs (docs/FLOWS.md §5, D466): every durable multi-step change the viewer may read, with
	 * filters in the URL, and the flow kinds people may start by hand. A tab of Activity (D317).
	 */
	let { data, form }: PageProps = $props();
	const tabs = $derived(activityTabs(data.permissions));

	type Row = (typeof data.runs)[number];

	const columns = $derived<DataColumn<Row>[]>([
		{
			id: 'run',
			header: 'Run',
			value: (row) => `${row.title} ${row.kind} ${row.subject?.id ?? ''} ${row.id}`,
			cell: runCell,
			class: 'pl-4'
		},
		{ id: 'status', header: 'Status', value: (row) => row.status, cell: statusCell },
		{
			id: 'step',
			header: 'Step',
			value: (row) => row.step,
			cell: stepCell,
			class: 'hidden md:table-cell'
		},
		...(data.filters.scope === 'all'
			? [
					{
						id: 'org',
						header: 'Organisation',
						value: (row: Row) => (row.orgId ? (data.orgNames[row.orgId] ?? row.orgId) : 'Platform'),
						cell: orgCell,
						class: 'hidden lg:table-cell'
					}
				]
			: []),
		{
			id: 'updated',
			header: 'Updated',
			value: (row) => row.updatedAt,
			searchable: false,
			descFirst: true,
			cell: updatedCell,
			class: 'pr-4 text-right'
		}
	]);

	function setFilter(key: string, value: string | null) {
		const url = new URL(page.url.href);
		if (value === null || value === '' || value === 'all' || value === 'org')
			url.searchParams.delete(key);
		else url.searchParams.set(key, value);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- this page with new query parameters
		void goto(`${url.pathname}${url.search}`, { reset: false });
	}

	let starting = $state<string | null>(null);
	const submitStart: SubmitFunction = ({ formData }) => {
		starting = String(formData.get('kind') ?? '');
		return async ({ update }) => {
			starting = null;
			await update({ reset: false });
		};
	};
</script>

<svelte:head>
	<title>Runs · Activity · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<div>
		<PageHeader
			target="page.runs"
			eyebrow="Monitoring"
			title="Runs"
			description="Durable multi-step changes such as database moves and node rollouts. Each step is written down before the next starts, so a run survives a restart and always ends succeeded, failed or cancelled. Finished runs are kept for 30 days."
			bordered={tabs.length < 2}
		/>
		<PageTabs label="Activity" {tabs} />
	</div>

	<div class="flex flex-wrap items-center gap-3">
		<NativeSelect.Root
			class="h-8 w-40 text-sm"
			value={data.filters.status}
			onchange={(event) => setFilter('status', (event.currentTarget as HTMLSelectElement).value)}
			aria-label="Status"
		>
			<NativeSelect.Option value="all">Every status</NativeSelect.Option>
			<NativeSelect.Option value="active">Active</NativeSelect.Option>
			<NativeSelect.Option value="waiting">Waiting</NativeSelect.Option>
			<NativeSelect.Option value="running">Running</NativeSelect.Option>
			<NativeSelect.Option value="queued">Queued</NativeSelect.Option>
			<NativeSelect.Option value="failed">Failed</NativeSelect.Option>
			<NativeSelect.Option value="succeeded">Succeeded</NativeSelect.Option>
			<NativeSelect.Option value="cancelled">Cancelled</NativeSelect.Option>
		</NativeSelect.Root>
		<NativeSelect.Root
			class="h-8 w-48 text-sm"
			value={data.filters.kind ?? ''}
			onchange={(event) => setFilter('kind', (event.currentTarget as HTMLSelectElement).value)}
			aria-label="Kind"
		>
			<NativeSelect.Option value="">Every kind</NativeSelect.Option>
			{#each data.kinds as kind (kind.kind)}
				<NativeSelect.Option value={kind.kind}>{kind.title}</NativeSelect.Option>
			{/each}
		</NativeSelect.Root>
		{#if data.platformAdmin}
			<label class="flex items-center gap-2 text-sm text-muted-foreground">
				<input
					type="checkbox"
					class="size-3.5 accent-[var(--color-brand)]"
					checked={data.filters.scope === 'all'}
					onchange={(event) => setFilter('scope', event.currentTarget.checked ? 'all' : null)}
				/>
				Every organisation
			</label>
		{/if}
		{#if data.runs.length >= data.shown}
			<span class="ml-auto text-xs text-muted-foreground">The newest {data.shown} runs</span>
		{/if}
	</div>

	{#if data.runs.length === 0}
		<EmptyState
			icon={WorkflowIcon}
			title={data.filters.status === 'active' ? 'Nothing is running' : 'No runs yet'}
			description="A database move, a node rollout or another multi-step change shows up here as soon as it starts."
		/>
	{:else}
		<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
			<DataTable
				label="Flow runs"
				rows={data.runs}
				{columns}
				rowId={(row) => row.id}
				sort={{ id: 'updated', desc: true }}
			/>
		</div>
	{/if}

	<Panel
		title="Start a run"
		icon={PlayIcon}
		description="Flow kinds that can be started by hand. Internal flows, such as a database move or a node rollout, start from their own pages."
	>
		{#if data.startable.length === 0}
			<EmptyState
				compact
				icon={PlayIcon}
				title="Nothing to start here"
				description="No registered flow can be started by hand, or you lack the permission to start one. Start a database move from its database, and an update rollout from Nodes."
			/>
		{:else}
			<div class="divide-y">
				{#each data.startable as kind (kind.kind)}
					<form
						method="POST"
						action="?/start"
						class="space-y-3 py-4 first:pt-0 last:pb-0"
						use:enhance={submitStart}
					>
						<input type="hidden" name="kind" value={kind.kind} />
						<div>
							<p class="text-sm font-medium">{kind.title}</p>
							{#if kind.description}<p class="text-sm text-muted-foreground">
									{kind.description}
								</p>{/if}
						</div>
						{#if kind.fields.length > 0}
							<Field.Group class="grid gap-3 sm:grid-cols-2">
								{#each kind.fields as field (field.name)}
									<Field.Field>
										<Field.Label for="start-{kind.kind}-{field.name}">{field.label}</Field.Label>
										<Input
											id="start-{kind.kind}-{field.name}"
											name="field.{field.name}"
											placeholder={field.placeholder ?? undefined}
											required={field.required}
											autocomplete="off"
											spellcheck={false}
										/>
										{#if field.description}<Field.Description>{field.description}</Field.Description
											>{/if}
									</Field.Field>
								{/each}
							</Field.Group>
						{/if}
						{#if form?.message && form.kind === kind.kind}
							<Notice tone="danger">{form.message}</Notice>
						{/if}
						<Button type="submit" size="sm" disabled={starting !== null}>
							<PlayIcon />
							{starting === kind.kind ? 'Starting…' : 'Start'}
						</Button>
					</form>
				{/each}
			</div>
		{/if}
	</Panel>
</div>

{#snippet runCell(row: Row)}
	<div class="min-w-0">
		<a
			href={resolve('/(dashboard)/runs/[id]', { id: row.id })}
			class="text-sm font-medium underline-offset-4 hover:underline">{row.title}</a
		>
		<p class="truncate font-mono text-xs text-muted-foreground">
			{#if row.subject}{row.subject.kind} {row.subject.id} ·
			{/if}{row.id}
		</p>
	</div>
{/snippet}

{#snippet statusCell(row: Row)}
	{@const tone = toneClass[statusTone[row.status]]}
	<div class="flex flex-col items-start gap-0.5">
		<Badge variant="outline" class="gap-1.5">
			<span
				class="size-1.5 rounded-full {tone.dot} {row.status === 'running' ? 'animate-pulse' : ''}"
				aria-hidden="true"
			></span>
			{statusLabel[row.status]}
		</Badge>
		{#if row.status === 'waiting' && row.waitingFor}
			<span class="text-xs text-muted-foreground"
				>for <span class="font-mono">{row.waitingFor}</span></span
			>
		{:else if row.status === 'queued' && row.wakeAt}
			<span class="text-xs text-muted-foreground" title={formatDateTime(row.wakeAt)}
				>retrying after an error</span
			>
		{:else if row.cancelRequested}
			<span class="text-xs text-muted-foreground">cancel requested</span>
		{/if}
	</div>
{/snippet}

{#snippet stepCell(row: Row)}
	<span class="font-mono text-xs">{row.step}</span>
	{#if row.attempt > 0}<span class="text-xs text-muted-foreground">
			· attempt {row.attempt + 1}</span
		>{/if}
{/snippet}

{#snippet orgCell(row: Row)}
	<span class="text-sm">{row.orgId ? (data.orgNames[row.orgId] ?? row.orgId) : 'Platform'}</span>
{/snippet}

{#snippet updatedCell(row: Row)}
	<span class="text-xs text-muted-foreground tabular-nums" title={formatDateTime(row.updatedAt)}
		>{formatRelative(row.updatedAt)}</span
	>
{/snippet}
