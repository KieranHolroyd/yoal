<script lang="ts">
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import type { AiPolicyView } from '@yoal/contracts';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	const MODERATION: Record<string, string> = { off: 'Off', flag: 'Flag', block: 'Block' };
	const LOGGING: Record<string, string> = {
		off: 'Off',
		metadata: 'Metadata only',
		full: 'Full bodies'
	};

	let open = $state(false);
	let editing = $state<AiPolicyView | null>(null);
	let scope = $state<'org' | 'project' | 'key'>('org');
	let moderationInput = $state('off');
	let moderationOutput = $state('off');
	let moderationModel = $state('yoal/nsfw');
	let logging = $state('off');
	let key = $state(0);

	const projectName = (id: string | null) => {
		const project = data.projects.find((item) => item.id === id);
		return project ? project.name : id;
	};
	const keyName = (id: string | null) => {
		const item = data.keys.find((entry) => entry.id === id);
		return item ? item.name : id;
	};
	const hasOrgPolicy = $derived(data.policies.some((policy) => policy.scope === 'org'));

	function openCreate() {
		editing = null;
		scope = hasOrgPolicy ? 'project' : 'org';
		moderationInput = 'off';
		moderationOutput = 'off';
		moderationModel = 'yoal/nsfw';
		logging = 'off';
		key++;
		open = true;
	}

	function openEdit(row: AiPolicyView) {
		editing = row;
		scope = row.scope;
		moderationInput = row.moderation.input;
		moderationOutput = row.moderation.output;
		moderationModel = row.moderation.model;
		logging = row.logging;
		key++;
		open = true;
	}

	function remove(row: AiPolicyView) {
		askConfirm({
			title: `Delete ${row.name}?`,
			description:
				row.scope === 'org'
					? 'Requests fall back to no moderation and no logging unless a project or key policy applies.'
					: 'Requests fall back to the organisation policy.',
			confirmLabel: 'Delete policy',
			tone: 'danger',
			action: '?/delete',
			fields: { id: row.id, name: row.name }
		});
	}

	const SCOPE_ORDER = { key: 0, project: 1, org: 2 } as const;
	const columns: DataColumn<AiPolicyView>[] = [
		{ id: 'name', header: 'Policy', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{ id: 'scope', header: 'Applies to', value: (row) => SCOPE_ORDER[row.scope], cell: scopeCell },
		{
			id: 'moderation',
			header: 'Moderation',
			value: (row) => row.moderation.input,
			sortable: false,
			cell: moderationCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'logging',
			header: 'Logging',
			value: (row) => row.logging,
			cell: loggingCell,
			class: 'hidden lg:table-cell'
		},
		{
			id: 'caps',
			header: 'Caps',
			value: (row) => row.maxImages,
			searchable: false,
			sortable: false,
			cell: capsCell,
			class: 'hidden xl:table-cell font-mono text-xs tabular-nums text-muted-foreground'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];
</script>

<svelte:head>
	<title>AI policies · Yoal</title>
</svelte:head>

{#snippet nameCell(row: AiPolicyView)}
	<span class="text-sm font-medium">{row.name}</span>
{/snippet}

{#snippet scopeCell(row: AiPolicyView)}
	{#if row.scope === 'org'}
		<Badge variant="outline">Whole organisation</Badge>
	{:else if row.scope === 'project'}
		<span class="text-sm"
			><span class="text-muted-foreground">Project</span> {projectName(row.targetId)}</span
		>
	{:else}
		<span class="text-sm"
			><span class="text-muted-foreground">Key</span> {keyName(row.targetId)}</span
		>
	{/if}
{/snippet}

{#snippet moderationCell(row: AiPolicyView)}
	{#if row.moderation.input === 'off'}
		<span class="text-sm text-muted-foreground">Off</span>
	{:else}
		<div class="text-sm">
			<span>{MODERATION[row.moderation.input]} inputs</span>
			<span class="block font-mono text-xs text-muted-foreground"
				>{row.moderation.model} ≥ {Math.round(row.moderation.threshold * 100)}%</span
			>
		</div>
	{/if}
{/snippet}

{#snippet loggingCell(row: AiPolicyView)}
	<Badge
		variant={row.logging === 'full'
			? 'warning'
			: row.logging === 'metadata'
				? 'secondary'
				: 'outline'}
	>
		{LOGGING[row.logging]}
	</Badge>
{/snippet}

{#snippet capsCell(row: AiPolicyView)}
	{row.maxImages} images · {row.maxPdfPages} pages
{/snippet}

{#snippet actionsCell(row: AiPolicyView)}
	{#if area.can.policies}
		<RowMenu label={`Actions for ${row.name}`}>
			<DropdownMenu.Item onclick={() => openEdit(row)}>
				<PencilIcon />
				Edit
			</DropdownMenu.Item>
			<DropdownMenu.Separator />
			<DropdownMenu.Item variant="destructive" onclick={() => remove(row)}>
				<Trash2Icon />
				Delete
			</DropdownMenu.Item>
		</RowMenu>
	{/if}
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.policies"
		title="Policies"
		description="Check images and text with a moderation model before or after they reach a model, decide what the gateway logs, and cap request sizes. A key policy beats a project policy, which beats the organisation policy."
	>
		{#if area.enabled && area.can.policies}
			<Button onclick={openCreate}>
				<PlusIcon />
				New policy
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		{#if data.policies.length === 0}
			<EmptyState
				icon={ShieldCheckIcon}
				title="No policies"
				description="Without one, nothing is moderated and only usage counts are kept. Start with an organisation policy, then override it for particular projects or keys."
			>
				{#if area.can.policies}
					<Button onclick={openCreate}><PlusIcon />New policy</Button>
				{/if}
			</EmptyState>
		{:else}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="AI policies"
					rows={data.policies}
					{columns}
					rowId={(row) => row.id}
					sort={{ id: 'scope', desc: true }}
				/>
			</div>
		{/if}
	</AiGate>
</div>

{#if area.can.policies}
	<FormDialog
		bind:open
		icon={ShieldCheckIcon}
		title={editing ? `Edit ${editing.name}` : 'New policy'}
		action={editing ? '?/update' : '?/create'}
		submitLabel={editing ? 'Save' : 'Create policy'}
		size="lg"
	>
		{#if editing}<input type="hidden" name="id" value={editing.id} />{/if}
		{#key key}
			<Field.Group>
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field data-invalid={errors.name ? true : undefined}>
						<Field.Label for="policy-name">Name</Field.Label>
						<Input
							id="policy-name"
							name="name"
							value={editing?.name ?? ''}
							placeholder="Default"
							required
						/>
						{#if errors.name}<Field.Error>{errors.name}</Field.Error>{/if}
					</Field.Field>
					<Field.Field>
						<Field.Label for="policy-scope">Applies to</Field.Label>
						<NativeSelect.Root
							id="policy-scope"
							name="scope"
							bind:value={scope}
							disabled={Boolean(editing)}
							class="w-full"
						>
							<NativeSelect.Option value="org">Whole organisation</NativeSelect.Option>
							<NativeSelect.Option value="project" disabled={data.projects.length === 0}
								>A project</NativeSelect.Option
							>
							<NativeSelect.Option value="key" disabled={data.keys.length === 0}
								>A key</NativeSelect.Option
							>
						</NativeSelect.Root>
					</Field.Field>
				</div>

				{#if !editing && scope === 'project'}
					<Field.Field data-invalid={errors.targetId ? true : undefined}>
						<Field.Label for="policy-project">Project</Field.Label>
						<NativeSelect.Root id="policy-project" name="project" class="w-full" required>
							{#each data.projects as project (project.id)}
								<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
						{#if errors.targetId}<Field.Error>{errors.targetId}</Field.Error>{/if}
					</Field.Field>
				{:else if !editing && scope === 'key'}
					<Field.Field data-invalid={errors.targetId ? true : undefined}>
						<Field.Label for="policy-key">Key</Field.Label>
						<NativeSelect.Root id="policy-key" name="key" class="w-full" required>
							{#each data.keys as item (item.id)}
								<NativeSelect.Option value={item.id}
									>{item.name} ({item.start}…)</NativeSelect.Option
								>
							{/each}
						</NativeSelect.Root>
						{#if errors.targetId}<Field.Error>{errors.targetId}</Field.Error>{/if}
					</Field.Field>
				{/if}

				<Field.Set>
					<Field.Legend variant="label">Moderation</Field.Legend>
					<input type="hidden" name="moderationOutput" value={moderationOutput} />
					<Field.Field>
						<Field.Label for="policy-mod-in">Check what callers send</Field.Label>
						<NativeSelect.Root
							id="policy-mod-in"
							name="moderationInput"
							bind:value={moderationInput}
							class="w-full"
						>
							<NativeSelect.Option value="off">Don't check</NativeSelect.Option>
							<NativeSelect.Option value="flag">Check and flag</NativeSelect.Option>
							<NativeSelect.Option value="block">Check and block</NativeSelect.Option>
						</NativeSelect.Root>
					</Field.Field>
					{#if moderationInput !== 'off'}
						<div class="grid gap-4 sm:grid-cols-[1fr_8rem]">
							<Field.Field>
								<Field.Label for="policy-mod-model">Moderation model</Field.Label>
								<RoutePicker
									id="policy-mod-model"
									name="moderationModel"
									bind:value={moderationModel}
									choices={data.choices}
									task="moderate"
									extra={['yoal/nsfw']}
								/>
							</Field.Field>
							<Field.Field>
								<Field.Label for="policy-threshold">Threshold</Field.Label>
								<Input
									id="policy-threshold"
									name="threshold"
									type="number"
									min="1"
									max="99"
									value={Math.round((editing?.moderation.threshold ?? 0.7) * 100)}
								/>
								<Field.Description>Score, %.</Field.Description>
							</Field.Field>
						</div>
						<Field.Description>
							Flag marks the response with x-yoal-moderation-* headers; block rejects the request
							with moderation_blocked. Nudity classifiers judge adult content only; they do not
							detect CSAM.
						</Field.Description>
					{:else}
						<input type="hidden" name="moderationModel" value={moderationModel} />
					{/if}
				</Field.Set>

				<Field.Field>
					<Field.Label for="policy-logging">Request logging</Field.Label>
					<NativeSelect.Root id="policy-logging" name="logging" bind:value={logging} class="w-full">
						<NativeSelect.Option value="off">Usage counts only</NativeSelect.Option>
						<NativeSelect.Option value="metadata"
							>Metadata: route, status, timings, token counts</NativeSelect.Option
						>
						<NativeSelect.Option value="full">Full: also prompts and responses</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>
				{#if logging === 'full'}
					<Notice tone="warning" title="Prompts and responses will be stored">
						Bodies are kept in this organisation's logs, readable by anyone with log access. Tell
						your users, and avoid it for personal or regulated data.
					</Notice>
				{/if}

				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="policy-images">Max images per request</Field.Label>
						<Input
							id="policy-images"
							name="maxImages"
							type="number"
							min="1"
							max="50"
							value={editing?.maxImages ?? 10}
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="policy-pages">Max PDF pages per request</Field.Label>
						<Input
							id="policy-pages"
							name="maxPdfPages"
							type="number"
							min="1"
							max="200"
							value={editing?.maxPdfPages ?? 50}
						/>
					</Field.Field>
				</div>
			</Field.Group>
		{/key}
	</FormDialog>
{/if}
