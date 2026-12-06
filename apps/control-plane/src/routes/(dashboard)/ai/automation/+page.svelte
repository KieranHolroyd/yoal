<script lang="ts">
	import { resolve } from '$app/paths';
	import BanIcon from '@lucide/svelte/icons/ban';
	import FileScanIcon from '@lucide/svelte/icons/file-scan';
	import ListChecksIcon from '@lucide/svelte/icons/list-checks';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import WorkflowIcon from '@lucide/svelte/icons/workflow';
	import type { AiJobView, AiUploadRuleView, AiUploadRunView } from '@yoal/contracts';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import { aiStatusTone, taskLabel } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	const ACTIONS: Record<string, { label: string; task: string; model: string; hint: string }> = {
		moderate: {
			label: 'Check for nudity',
			task: 'moderate',
			model: 'yoal/nsfw',
			hint: 'Flags adult images. It does not detect CSAM.'
		},
		read: {
			label: 'Read text (OCR)',
			task: 'read',
			model: '',
			hint: 'Writes the extracted text and layout to the sidecar.'
		},
		detect: {
			label: 'Detect objects',
			task: 'detect',
			model: '',
			hint: 'Writes labelled boxes to the sidecar.'
		}
	};

	let open = $state(false);
	let storage = $state('');
	let bucket = $state('');
	let action = $state('moderate');
	let model = $state('yoal/nsfw');
	let outcome = $state<'none' | 'quarantine' | 'approve'>('quarantine');
	let toggling = $state<string | null>(null);

	const buckets = $derived(data.storages.find((item) => item.name === storage)?.buckets ?? []);
	const ruleNames = $derived(new Map(data.rules.map((rule) => [rule.id, rule.name])));

	function openCreate() {
		storage = data.storages[0]?.name ?? '';
		bucket = data.storages[0]?.buckets[0] ?? '';
		action = 'moderate';
		model = 'yoal/nsfw';
		outcome = 'quarantine';
		open = true;
	}

	function pickStorage(next: string) {
		storage = next;
		bucket = data.storages.find((item) => item.name === next)?.buckets[0] ?? '';
	}

	function pickAction(next: string) {
		action = next;
		model = ACTIONS[next]?.model ?? '';
	}

	async function setEnabled(rule: AiUploadRuleView, enabled: boolean) {
		toggling = rule.id;
		await runAction('?/setRuleEnabled', { id: rule.id, enabled: enabled ? '1' : '0' });
		toggling = null;
	}

	function removeRule(rule: AiUploadRuleView) {
		askConfirm({
			title: `Delete ${rule.name}?`,
			description:
				'New uploads are no longer checked. Objects it already moved, tagged or wrote sidecars for stay as they are.',
			confirmLabel: 'Delete rule',
			tone: 'danger',
			action: '?/deleteRule',
			fields: { id: rule.id, name: rule.name }
		});
	}

	function cancelJob(job: AiJobView) {
		askConfirm({
			title: 'Cancel this job?',
			description: `${job.completedItems} of ${job.totalItems} items are done and keep their results. The rest are skipped.`,
			confirmLabel: 'Cancel job',
			tone: 'danger',
			action: '?/cancelJob',
			fields: { id: job.id }
		});
	}

	const ruleColumns: DataColumn<AiUploadRuleView>[] = [
		{ id: 'name', header: 'Rule', value: (row) => row.name, cell: ruleNameCell, class: 'pl-4' },
		{ id: 'action', header: 'Does', value: (row) => row.action, cell: ruleActionCell },
		{
			id: 'outcome',
			header: 'Then',
			value: (row) => row.quarantinePrefix ?? row.approvePrefix ?? '',
			sortable: false,
			cell: ruleOutcomeCell,
			class: 'hidden lg:table-cell'
		},
		{
			id: 'enabled',
			header: 'On',
			value: (row) => (row.enabled ? 1 : 0),
			searchable: false,
			cell: ruleEnabledCell
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: ruleActionsCell, class: 'w-0 pr-4' }
	];

	const jobColumns: DataColumn<AiJobView>[] = [
		{ id: 'task', header: 'Job', value: (row) => row.task, cell: jobTaskCell, class: 'pl-4' },
		{ id: 'status', header: 'Status', value: (row) => row.status, cell: jobStatusCell },
		{
			id: 'progress',
			header: 'Progress',
			value: (row) => row.completedItems / Math.max(1, row.totalItems),
			searchable: false,
			cell: jobProgressCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'created',
			header: 'Started',
			value: (row) => row.createdAt,
			searchable: false,
			descFirst: true,
			cell: jobCreatedCell,
			class: 'hidden sm:table-cell text-sm text-muted-foreground'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: jobActionsCell, class: 'w-0 pr-4' }
	];
</script>

<svelte:head>
	<title>AI automation · Yoal</title>
</svelte:head>

{#snippet ruleNameCell(row: AiUploadRuleView)}
	<span class="block text-sm font-medium">{row.name}</span>
	<span class="block truncate font-mono text-xs text-muted-foreground"
		>{row.storageName}/{row.bucket}/{row.prefix ?? ''}*{row.suffix ?? ''}</span
	>
{/snippet}

{#snippet ruleActionCell(row: AiUploadRuleView)}
	<span class="text-sm">{ACTIONS[row.action]?.label ?? row.action}</span>
	<span class="block font-mono text-xs text-muted-foreground">{row.model}</span>
{/snippet}

{#snippet ruleOutcomeCell(row: AiUploadRuleView)}
	<div class="flex flex-wrap gap-1">
		{#if row.quarantinePrefix}<Badge variant="warning">Flagged → {row.quarantinePrefix}</Badge>{/if}
		{#if row.approvePrefix}<Badge variant="success">Approved → {row.approvePrefix}</Badge>{/if}
		{#if row.writeSidecar}<Badge variant="outline">Sidecar</Badge>{/if}
		{#if row.writeTags}<Badge variant="outline">Tags</Badge>{/if}
	</div>
{/snippet}

{#snippet ruleEnabledCell(row: AiUploadRuleView)}
	{#if area.can.policies}
		<Switch
			checked={row.enabled}
			disabled={toggling === row.id}
			onCheckedChange={(on) => setEnabled(row, on)}
			aria-label={`${row.enabled ? 'Pause' : 'Resume'} ${row.name}`}
		/>
	{:else}
		<Badge variant={row.enabled ? 'success' : 'secondary'}>{row.enabled ? 'On' : 'Paused'}</Badge>
	{/if}
{/snippet}

{#snippet ruleActionsCell(row: AiUploadRuleView)}
	{#if area.can.policies}
		<RowMenu label={`Actions for ${row.name}`}>
			<DropdownMenu.Item variant="destructive" onclick={() => removeRule(row)}>
				<Trash2Icon />
				Delete
			</DropdownMenu.Item>
		</RowMenu>
	{/if}
{/snippet}

{#snippet jobTaskCell(row: AiJobView)}
	<span class="block text-sm font-medium">{taskLabel(row.task)}</span>
	<span class="block font-mono text-xs text-muted-foreground">{row.model}</span>
{/snippet}

{#snippet jobStatusCell(row: AiJobView)}
	<StatusBadge status={row.status} tone={aiStatusTone(row.status)} />
	{#if row.error}<p class="max-w-56 truncate text-xs text-destructive" title={row.error}>
			{row.error}
		</p>{/if}
{/snippet}

{#snippet jobProgressCell(row: AiJobView)}
	<div class="w-40 space-y-1">
		<Progress value={row.completedItems + row.failedItems} max={Math.max(1, row.totalItems)} />
		<p class="text-xs text-muted-foreground tabular-nums">
			{row.completedItems}/{row.totalItems} done{row.failedItems
				? ` · ${row.failedItems} failed`
				: ''}
		</p>
	</div>
{/snippet}

{#snippet jobCreatedCell(row: AiJobView)}
	{formatRelative(row.createdAt)}
{/snippet}

{#snippet jobActionsCell(row: AiJobView)}
	{#if row.status === 'queued' || row.status === 'running'}
		<RowMenu label="Job actions">
			<DropdownMenu.Item variant="destructive" onclick={() => cancelJob(row)}>
				<BanIcon />
				Cancel
			</DropdownMenu.Item>
		</RowMenu>
	{/if}
{/snippet}

{#snippet runRow(run: AiUploadRunView)}
	<li class="flex items-center gap-3 px-4 py-2.5">
		<StatusBadge
			status={run.status === 'completed' ? (run.flagged ? 'flagged' : 'approved') : run.status}
			tone={run.status === 'failed'
				? 'danger'
				: run.flagged
					? 'warning'
					: run.status === 'completed'
						? 'success'
						: 'info'}
		/>
		<div class="min-w-0 flex-1">
			<p class="truncate font-mono text-xs">{run.bucket}/{run.objectKey}</p>
			<p class="truncate text-xs text-muted-foreground">
				{ruleNames.get(run.ruleId) ?? run.ruleId}{run.movedToKey
					? ` · moved to ${run.movedToKey}`
					: ''}{run.error ? ` · ${run.error}` : ''}
			</p>
		</div>
		<span class="shrink-0 text-xs text-muted-foreground">{formatRelative(run.createdAt)}</span>
	</li>
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.automation"
		title="Automation"
		description="Check every new upload to a bucket, and follow batch jobs started from the API or CLI."
	>
		{#if area.enabled && area.can.policies && data.storages.length > 0}
			<Button onclick={openCreate}>
				<PlusIcon />
				New upload rule
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		<Panel
			title="Upload rules"
			icon={FileScanIcon}
			count={data.rules.length}
			description="When an object lands in the bucket, a model checks it. Flagged objects can be moved out of the way; approved ones can be promoted from a private staging prefix."
			flush
		>
			{#if data.rules.length === 0}
				<div class="px-4 py-6">
					<EmptyState
						compact
						icon={FileScanIcon}
						title="No upload rules"
						description={data.storages.length === 0
							? 'Create an object storage instance with a bucket first.'
							: 'For example: check every image uploaded to avatars/ and move flagged ones to quarantine/.'}
					>
						{#if data.storages.length === 0}
							<Button variant="outline" href={resolve('/(dashboard)/storage')}>Open storage</Button>
						{:else if area.can.policies}
							<Button onclick={openCreate}><PlusIcon />New upload rule</Button>
						{/if}
					</EmptyState>
				</div>
			{:else}
				<DataTable
					label="Upload rules"
					rows={data.rules}
					columns={ruleColumns}
					rowId={(row) => row.id}
					sort={{ id: 'name', desc: false }}
				/>
			{/if}
		</Panel>

		{#if data.runs.length > 0}
			<Panel title="Recent uploads checked" icon={ListChecksIcon} count={data.runs.length} flush>
				<ul class="divide-y">
					{#each data.runs as run (run.id)}{@render runRow(run)}{/each}
				</ul>
			</Panel>
		{/if}

		<Panel
			title="Batch jobs"
			icon={WorkflowIcon}
			count={data.jobs.length}
			description="Read, moderate, detect or transcribe many files at once. Results are written as JSON Lines."
			flush
		>
			{#if data.jobs.length === 0}
				<p class="px-4 py-4 text-sm text-muted-foreground">
					Start one with <code class="font-mono">POST /v1/jobs</code> on the gateway or
					<code class="font-mono">yoal ai jobs create</code>.
				</p>
			{:else}
				<DataTable
					label="Batch jobs"
					rows={data.jobs}
					columns={jobColumns}
					rowId={(row) => row.id}
					sort={{ id: 'created', desc: true }}
				/>
			{/if}
		</Panel>
	</AiGate>
</div>

{#if area.can.policies && data.storages.length > 0}
	<FormDialog
		bind:open
		icon={FileScanIcon}
		title="New upload rule"
		description="Applies to objects uploaded from now on."
		action="?/createRule"
		submitLabel="Create rule"
		size="lg"
	>
		<Field.Group>
			<Field.Field data-invalid={errors.name ? true : undefined}>
				<Field.Label for="rule-name">Name</Field.Label>
				<Input id="rule-name" name="name" placeholder="check-avatars" required />
				{#if errors.name}<Field.Error>{errors.name}</Field.Error>{/if}
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="rule-storage">Storage</Field.Label>
					<NativeSelect.Root
						id="rule-storage"
						name="storage"
						value={storage}
						onchange={(event) => pickStorage((event.currentTarget as HTMLSelectElement).value)}
						class="w-full"
					>
						{#each data.storages as item (item.name)}
							<NativeSelect.Option value={item.name}>{item.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</Field.Field>
				<Field.Field data-invalid={errors.bucket ? true : undefined}>
					<Field.Label for="rule-bucket">Bucket</Field.Label>
					{#if buckets.length > 0}
						<NativeSelect.Root id="rule-bucket" name="bucket" bind:value={bucket} class="w-full">
							{#each buckets as item (item)}
								<NativeSelect.Option value={item}>{item}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					{:else}
						<Input
							id="rule-bucket"
							name="bucket"
							bind:value={bucket}
							required
							placeholder="uploads"
						/>
					{/if}
					{#if errors.bucket}<Field.Error>{errors.bucket}</Field.Error>{/if}
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="rule-prefix">Only keys starting with</Field.Label>
					<Input id="rule-prefix" name="prefix" placeholder="avatars/" class="font-mono text-sm" />
				</Field.Field>
				<Field.Field>
					<Field.Label for="rule-suffix">Only keys ending with</Field.Label>
					<Input id="rule-suffix" name="suffix" placeholder=".jpg" class="font-mono text-sm" />
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="rule-action">Check</Field.Label>
					<NativeSelect.Root
						id="rule-action"
						name="action"
						value={action}
						onchange={(event) => pickAction((event.currentTarget as HTMLSelectElement).value)}
						class="w-full"
					>
						{#each Object.entries(ACTIONS) as [value, item] (value)}
							<NativeSelect.Option {value}>{item.label}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
					<Field.Description>{ACTIONS[action]?.hint}</Field.Description>
				</Field.Field>
				<Field.Field data-invalid={errors.model ? true : undefined}>
					<Field.Label for="rule-model">Model</Field.Label>
					{#key action}
						<RoutePicker
							id="rule-model"
							name="model"
							bind:value={model}
							choices={data.choices}
							task={ACTIONS[action]?.task}
							extra={action === 'moderate' ? ['yoal/nsfw'] : []}
							required
						/>
					{/key}
					{#if errors.model}<Field.Error>{errors.model}</Field.Error>{/if}
				</Field.Field>
			</div>

			{#if action === 'moderate'}
				<Field.Set>
					<Field.Legend variant="label">Then</Field.Legend>
					<NativeSelect.Root bind:value={outcome} class="w-full" aria-label="What happens next">
						<NativeSelect.Option value="quarantine"
							>Move flagged objects to a quarantine prefix</NativeSelect.Option
						>
						<NativeSelect.Option value="approve"
							>Promote approved objects to a public prefix</NativeSelect.Option
						>
						<NativeSelect.Option value="none">Only record the result</NativeSelect.Option>
					</NativeSelect.Root>
					<div class="grid gap-4 sm:grid-cols-[1fr_8rem]">
						{#if outcome === 'quarantine'}
							<Field.Field>
								<Field.Label for="rule-quarantine">Quarantine prefix</Field.Label>
								<Input
									id="rule-quarantine"
									name="quarantinePrefix"
									value="quarantine/"
									class="font-mono text-sm"
								/>
							</Field.Field>
						{:else if outcome === 'approve'}
							<Field.Field>
								<Field.Label for="rule-approve">Approved prefix</Field.Label>
								<Input
									id="rule-approve"
									name="approvePrefix"
									value="public/"
									class="font-mono text-sm"
								/>
								<Field.Description
									>Upload to a private staging prefix; clean objects are moved here.</Field.Description
								>
							</Field.Field>
						{:else}
							<div></div>
						{/if}
						<Field.Field>
							<Field.Label for="rule-threshold">Threshold</Field.Label>
							<Input
								id="rule-threshold"
								name="threshold"
								type="number"
								min="1"
								max="99"
								value="70"
							/>
							<Field.Description>Score, %.</Field.Description>
						</Field.Field>
					</div>
				</Field.Set>
			{/if}

			<div class="flex flex-wrap gap-x-6 gap-y-2">
				<Field.Field orientation="horizontal" class="w-auto">
					<Checkbox id="rule-sidecar" name="writeSidecar" value="1" checked />
					<Field.Label for="rule-sidecar" class="font-normal">
						Write <code class="font-mono text-xs">&lt;key&gt;.yoal-ai.json</code> next to the object
					</Field.Label>
				</Field.Field>
				<Field.Field orientation="horizontal" class="w-auto">
					<Checkbox id="rule-tags" name="writeTags" value="1" checked />
					<Field.Label for="rule-tags" class="font-normal"
						>Tag the object with the result</Field.Label
					>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}
