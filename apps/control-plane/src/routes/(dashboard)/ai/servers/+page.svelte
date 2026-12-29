<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import BotIcon from '@lucide/svelte/icons/bot';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import ServerForm from '../_lib/ServerForm.svelte';
	import SharedModels from '../_lib/SharedModels.svelte';
	import { aiStatusTone, engineLabel, IDLE_LABELS, taskLabel } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	let createOpen = $state(page.url.searchParams.get('new') === '1');
	let sharedOpen = $state(false);
	let query = $state('');
	let matched = $state(0);

	const platformModels = $derived(data.models.filter((model) => model.scope === 'platform'));
	const canCreate = $derived(area.can.createServer && data.models.length > 0);

	type Row = PageProps['data']['servers'][number];
	const detailHref = (row: Row) => resolve('/(dashboard)/ai/servers/[name]', { name: row.name });

	const columns: DataColumn<Row>[] = [
		{ id: 'name', header: 'Server', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{ id: 'status', header: 'Status', value: (row) => row.status, cell: statusCell },
		{
			id: 'tasks',
			header: 'Serves',
			value: (row) => row.tasks.map(taskLabel).join(' '),
			sortable: false,
			cell: tasksCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'resources',
			header: 'Resources',
			value: (row) => row.memoryMb,
			searchable: false,
			descFirst: true,
			cell: resourcesCell,
			class: 'hidden font-mono text-xs tabular-nums lg:table-cell'
		},
		{
			id: 'access',
			header: 'Access',
			value: (row) => row.attachments.map((item) => item.projectSlug).join(' '),
			sortable: false,
			cell: accessCell,
			class: 'hidden xl:table-cell'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];

	function remove(name: string) {
		askConfirm({
			title: `Delete ${name}?`,
			description:
				'The server stops and is removed. Apps calling it get model_not_found; cached weights are cleaned up when no other server uses them.',
			confirmLabel: 'Delete server',
			tone: 'danger',
			typeToConfirm: name,
			action: '?/delete',
			fields: { name }
		});
	}

	function restart(name: string) {
		askConfirm({
			title: `Restart ${name}?`,
			description:
				'Requests in flight fail and are not retried. Weights stay cached, so it comes back quickly.',
			confirmLabel: 'Restart',
			action: '?/restart',
			fields: { name }
		});
	}
</script>

<svelte:head>
	<title>AI servers · Yoal</title>
</svelte:head>

{#snippet nameCell(row: Row)}
	<a href={detailHref(row)} class="group block min-w-0">
		<span class="block truncate font-mono text-sm font-medium group-hover:underline"
			>{row.name}</span
		>
		<span class="block truncate text-xs text-muted-foreground"
			>{row.modelName} · {engineLabel(row.engine)}</span
		>
	</a>
{/snippet}

{#snippet statusCell(row: Row)}
	<div class="space-y-1">
		<StatusBadge status={row.status} tone={aiStatusTone(row.status)} />
		{#if row.statusReason && row.status !== 'stopped'}
			<p
				class={[
					'max-w-56 truncate text-xs',
					row.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'
				]}
				title={row.statusReason}
			>
				{row.statusReason}
			</p>
		{/if}
	</div>
{/snippet}

{#snippet tasksCell(row: Row)}
	<div class="flex flex-wrap gap-1">
		{#each row.tasks as task (task)}<Badge variant="secondary">{taskLabel(task)}</Badge>{/each}
	</div>
{/snippet}

{#snippet resourcesCell(row: Row)}
	<span>{row.memoryMb} MB · {row.cpus} vCPU</span>
	<span class="block text-muted-foreground">{IDLE_LABELS[row.idle.mode] ?? row.idle.mode}</span>
{/snippet}

{#snippet accessCell(row: Row)}
	<div class="flex flex-wrap gap-1">
		<Badge variant="outline">Gateway</Badge>
		{#if row.direct.public}<Badge variant="warning">Public URL</Badge>{/if}
		{#each row.attachments as attachment (attachment.projectId)}
			<Badge variant="secondary" class="font-mono">{attachment.projectSlug}</Badge>
		{/each}
	</div>
{/snippet}

{#snippet actionsCell(row: Row)}
	<RowMenu label={`Actions for ${row.name}`}>
		<DropdownMenu.Item onclick={() => goto(detailHref(row))}>
			<BotIcon />
			Open
		</DropdownMenu.Item>
		{#if area.can.updateServer}
			<DropdownMenu.Item onclick={() => restart(row.name)}>
				<RotateCcwIcon />
				Restart
			</DropdownMenu.Item>
		{/if}
		{#if area.can.deleteServer}
			<DropdownMenu.Separator />
			<DropdownMenu.Item variant="destructive" onclick={() => remove(row.name)}>
				<Trash2Icon />
				Delete
			</DropdownMenu.Item>
		{/if}
	</RowMenu>
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.servers"
		title="Servers"
		description="Models running on your nodes. Each one is callable through the gateway by name, and privately by the projects you attach."
	>
		{#if area.enabled && canCreate}
			<Button onclick={() => (createOpen = true)}>
				<PlusIcon />
				New server
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		{#if data.servers.length === 0}
			<EmptyState
				icon={BotIcon}
				title="No servers yet"
				description={data.models.length > 0
					? 'Pick a model from the catalogue and Yoal places it on a node with room, fetches and checks the weights, and runs it with no internet access.'
					: 'No models are enabled yet. A platform operator enables them in the catalogue.'}
			>
				{#if canCreate}
					<Button onclick={() => (createOpen = true)}><PlusIcon />New server</Button>
				{:else}
					<Button variant="outline" href={resolve('/(dashboard)/ai/models')}
						>Open the catalogue</Button
					>
				{/if}
			</EmptyState>
		{:else}
			<div class="flex flex-wrap items-center justify-between gap-3">
				<InputGroup.Root class="max-w-xs bg-card">
					<InputGroup.Input
						placeholder="Search servers"
						bind:value={query}
						aria-label="Search servers"
					/>
					<InputGroup.Addon><SearchIcon /></InputGroup.Addon>
					{#if query}
						<InputGroup.Addon align="inline-end">
							<InputGroup.Text class="font-mono text-xs">{matched}</InputGroup.Text>
						</InputGroup.Addon>
					{/if}
				</InputGroup.Root>
				<p class="text-sm text-muted-foreground">
					{data.servers.length}
					{data.servers.length === 1 ? 'server' : 'servers'}
				</p>
			</div>
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="AI servers"
					rows={data.servers}
					{columns}
					rowId={(row) => row.id}
					search={query.trim()}
					sort={{ id: 'name', desc: false }}
					onmatch={(count) => (matched = count)}
				/>
			</div>
		{/if}

		<Panel
			title="Shared models"
			icon={GlobeIcon}
			description="Run by the platform and callable by every key in this organisation. Nudity classifiers judge adult content only; they do not detect CSAM."
			flush
		>
			{#snippet actions()}
				{#if area.can.catalogue && platformModels.length > 0}
					<Button variant="outline" size="sm" onclick={() => (sharedOpen = true)}>
						<PlusIcon />
						Share a model
					</Button>
				{/if}
			{/snippet}
			{#if data.shared.length === 0}
				<p class="px-4 py-4 text-sm text-muted-foreground">No shared models yet.</p>
			{:else}
				<SharedModels shared={data.shared} canToggle={area.can.catalogue} />
			{/if}
		</Panel>
	</AiGate>
</div>

{#if canCreate}
	<FormDialog
		bind:open={createOpen}
		icon={BotIcon}
		title="New server"
		description="Runs one model on a node with enough free memory."
		action="?/create"
		submitLabel="Start server"
		size="lg"
	>
		<ServerForm
			models={data.models}
			projects={data.projects}
			{errors}
			initialModel={page.url.searchParams.get('model') ?? ''}
		/>
	</FormDialog>
{/if}

{#if area.can.catalogue && platformModels.length > 0}
	<FormDialog
		bind:open={sharedOpen}
		icon={GlobeIcon}
		title="Share a model"
		description="A platform-run server every organisation can call through the gateway, with a fair share of its capacity each."
		action="?/createShared"
		submitLabel="Start shared model"
		size="lg"
	>
		<ServerForm models={platformModels} {errors} shared />
	</FormDialog>
{/if}
