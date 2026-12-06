<script lang="ts">
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlugIcon from '@lucide/svelte/icons/plug';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import type { AiProviderView } from '@yoal/contracts';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { displayUrl, formatRelative } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	const PRESETS = [
		{
			id: 'openai',
			label: 'OpenAI',
			kind: 'openai-compatible',
			baseUrl: 'https://api.openai.com/v1',
			example: 'gpt-4o-mini'
		},
		{
			id: 'anthropic',
			label: 'Anthropic',
			kind: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			example: 'claude-sonnet-5-5'
		},
		{
			id: 'openrouter',
			label: 'OpenRouter',
			kind: 'openai-compatible',
			baseUrl: 'https://openrouter.ai/api/v1',
			example: 'meta-llama/llama-3.3-70b-instruct'
		},
		{
			id: 'groq',
			label: 'Groq',
			kind: 'openai-compatible',
			baseUrl: 'https://api.groq.com/openai/v1',
			example: 'llama-3.3-70b-versatile'
		},
		{
			id: 'together',
			label: 'Together',
			kind: 'openai-compatible',
			baseUrl: 'https://api.together.xyz/v1',
			example: 'meta-llama/Llama-3.3-70B-Instruct-Turbo'
		},
		{
			id: 'mistral',
			label: 'Mistral',
			kind: 'openai-compatible',
			baseUrl: 'https://api.mistral.ai/v1',
			example: 'mistral-small-latest'
		},
		{ id: 'custom', label: 'Other', kind: 'openai-compatible', baseUrl: '', example: 'my-model' }
	] as const;

	let createOpen = $state(false);
	let presetId = $state<string>('openai');
	let name = $state('openai');
	let baseUrl = $state<string>(PRESETS[0].baseUrl);
	const preset = $derived(PRESETS.find((item) => item.id === presetId) ?? PRESETS[0]);

	let editing = $state<AiProviderView | null>(null);
	let editOpen = $state(false);
	let toggling = $state<string | null>(null);

	function choose(id: string) {
		if (!id) return;
		const next = PRESETS.find((item) => item.id === id) ?? PRESETS[0];
		presetId = next.id;
		baseUrl = next.baseUrl;
		if (!name || PRESETS.some((item) => item.id === name))
			name = next.id === 'custom' ? '' : next.id;
	}

	function openCreate() {
		choose('openai');
		name = 'openai';
		createOpen = true;
	}

	function openEdit(row: AiProviderView) {
		editing = row;
		editOpen = true;
	}

	async function setEnabled(row: AiProviderView, enabled: boolean) {
		toggling = row.id;
		await runAction('?/setEnabled', { id: row.id, enabled: enabled ? '1' : '0' });
		toggling = null;
	}

	function remove(row: AiProviderView) {
		askConfirm({
			title: `Remove ${row.name}?`,
			description: `The stored API key is deleted. Calls to ${row.name}/… and aliases that point at it fail until you reconnect it.`,
			confirmLabel: 'Remove provider',
			tone: 'danger',
			action: '?/delete',
			fields: { id: row.id, name: row.name }
		});
	}

	const columns: DataColumn<AiProviderView>[] = [
		{ id: 'name', header: 'Provider', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{
			id: 'models',
			header: 'Models',
			value: (row) => row.models.join(' '),
			sortable: false,
			cell: modelsCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'updated',
			header: 'Updated',
			value: (row) => row.updatedAt,
			searchable: false,
			descFirst: true,
			cell: updatedCell,
			class: 'hidden lg:table-cell text-sm text-muted-foreground'
		},
		{
			id: 'enabled',
			header: 'On',
			value: (row) => (row.enabled ? 1 : 0),
			searchable: false,
			cell: enabledCell
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];
</script>

<svelte:head>
	<title>AI providers · Yoal</title>
</svelte:head>

{#snippet nameCell(row: AiProviderView)}
	<div class="min-w-0">
		<p class="flex items-center gap-2 text-sm font-medium">
			<span class="font-mono">{row.name}</span>
			<Badge variant="outline">{row.kind === 'anthropic' ? 'Anthropic' : 'OpenAI-compatible'}</Badge
			>
		</p>
		<p class="truncate text-xs text-muted-foreground">{displayUrl(row.baseUrl)}</p>
	</div>
{/snippet}

{#snippet modelsCell(row: AiProviderView)}
	{#if row.models.length === 0}
		<span class="text-sm text-muted-foreground"
			>Any model · <code class="font-mono">{row.name}/&lt;model&gt;</code></span
		>
	{:else}
		<div class="flex max-w-80 flex-wrap gap-1">
			{#each row.models.slice(0, 4) as model (model)}<Badge variant="secondary" class="font-mono"
					>{model}</Badge
				>{/each}
			{#if row.models.length > 4}<Badge variant="outline">+{row.models.length - 4}</Badge>{/if}
		</div>
	{/if}
{/snippet}

{#snippet updatedCell(row: AiProviderView)}
	{formatRelative(row.updatedAt)}
{/snippet}

{#snippet enabledCell(row: AiProviderView)}
	{#if area.can.providers}
		<Switch
			checked={row.enabled}
			disabled={toggling === row.id}
			onCheckedChange={(on) => setEnabled(row, on)}
			aria-label={`Turn ${row.name} ${row.enabled ? 'off' : 'on'}`}
		/>
	{:else}
		<Badge variant={row.enabled ? 'success' : 'secondary'}>{row.enabled ? 'On' : 'Off'}</Badge>
	{/if}
{/snippet}

{#snippet actionsCell(row: AiProviderView)}
	{#if area.can.providers}
		<RowMenu label={`Actions for ${row.name}`}>
			<DropdownMenu.Item onclick={() => openEdit(row)}>
				<PencilIcon />
				Edit
			</DropdownMenu.Item>
			<DropdownMenu.Separator />
			<DropdownMenu.Item variant="destructive" onclick={() => remove(row)}>
				<Trash2Icon />
				Remove
			</DropdownMenu.Item>
		</RowMenu>
	{/if}
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.providers"
		title="Providers"
		description="Connect OpenAI, Anthropic or any OpenAI-compatible API with your own key. Apps call them through the same gateway and keys as your own models, with the same limits and usage records."
	>
		{#if area.enabled && area.can.providers}
			<Button onclick={openCreate}>
				<PlusIcon />
				Connect provider
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		{#if data.providers.length === 0}
			<EmptyState
				icon={PlugIcon}
				title="No providers connected"
				description="Your key is sealed at rest and only sent to the gateway nodes. It is never shown again, here or in the API."
			>
				{#if area.can.providers}
					<Button onclick={openCreate}><PlusIcon />Connect provider</Button>
				{/if}
			</EmptyState>
		{:else}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="AI providers"
					rows={data.providers}
					{columns}
					rowId={(row) => row.id}
					sort={{ id: 'name', desc: false }}
				/>
			</div>
		{/if}
	</AiGate>
</div>

{#if area.can.providers}
	<FormDialog
		bind:open={createOpen}
		icon={PlugIcon}
		title="Connect provider"
		description="Requests are forwarded with your key; the provider bills you directly."
		action="?/create"
		submitLabel="Connect"
		size="lg"
	>
		<input type="hidden" name="kind" value={preset.kind} />
		<Field.Group>
			<Field.Field>
				<Field.Label>Provider</Field.Label>
				<ToggleGroup.Root
					type="single"
					variant="outline"
					size="sm"
					value={presetId}
					onValueChange={choose}
					class="flex-wrap"
					aria-label="Provider"
				>
					{#each PRESETS as item (item.id)}
						<ToggleGroup.Item value={item.id}>{item.label}</ToggleGroup.Item>
					{/each}
				</ToggleGroup.Root>
			</Field.Field>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field data-invalid={errors.name ? true : undefined}>
					<Field.Label for="provider-name">Name</Field.Label>
					<Input
						id="provider-name"
						name="name"
						bind:value={name}
						required
						class="font-mono"
						placeholder="openai"
					/>
					{#if errors.name}<Field.Error>{errors.name}</Field.Error>{:else}<Field.Description
							>Apps call <code class="font-mono">{name || 'name'}/{preset.example}</code
							></Field.Description
						>{/if}
				</Field.Field>
				<Field.Field data-invalid={errors.baseUrl ? true : undefined}>
					<Field.Label for="provider-url">Base URL</Field.Label>
					<Input
						id="provider-url"
						name="baseUrl"
						type="url"
						bind:value={baseUrl}
						required={presetId === 'custom'}
						placeholder="https://llm.example.com/v1"
						class="font-mono text-xs"
					/>
					{#if errors.baseUrl}<Field.Error>{errors.baseUrl}</Field.Error>{/if}
				</Field.Field>
			</div>
			<Field.Field data-invalid={errors.apiKey ? true : undefined}>
				<Field.Label for="provider-key">API key</Field.Label>
				<Input
					id="provider-key"
					name="apiKey"
					type="password"
					autocomplete="off"
					required
					class="font-mono"
				/>
				{#if errors.apiKey}<Field.Error>{errors.apiKey}</Field.Error>{/if}
			</Field.Field>
			<Field.Field data-invalid={errors.models ? true : undefined}>
				<Field.Label for="provider-models">Allowed models</Field.Label>
				<Textarea
					id="provider-models"
					name="models"
					rows={3}
					placeholder={preset.example}
					class="font-mono text-xs"
				/>
				{#if errors.models}<Field.Error>{errors.models}</Field.Error>{:else}<Field.Description
						>One per line. Leave empty to allow any model the provider offers.</Field.Description
					>{/if}
			</Field.Field>
		</Field.Group>
	</FormDialog>

	{#if editing}
		<FormDialog
			bind:open={editOpen}
			icon={PlugIcon}
			title={`Edit ${editing.name}`}
			action="?/update"
			submitLabel="Save"
			size="lg"
		>
			<input type="hidden" name="id" value={editing.id} />
			<Field.Group>
				<Field.Field data-invalid={errors.baseUrl ? true : undefined}>
					<Field.Label for="edit-url">Base URL</Field.Label>
					<Input
						id="edit-url"
						name="baseUrl"
						type="url"
						value={editing.baseUrl}
						class="font-mono text-xs"
					/>
					{#if errors.baseUrl}<Field.Error>{errors.baseUrl}</Field.Error>{/if}
				</Field.Field>
				<Field.Field>
					<Field.Label for="edit-key">Replace API key</Field.Label>
					<Input
						id="edit-key"
						name="apiKey"
						type="password"
						autocomplete="off"
						placeholder="Keep the current key"
						class="font-mono"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="edit-models">Allowed models</Field.Label>
					<Textarea
						id="edit-models"
						name="models"
						rows={4}
						value={editing.models.join('\n')}
						placeholder="Any model"
						class="font-mono text-xs"
					/>
					<Field.Description>One per line. Empty allows any model.</Field.Description>
				</Field.Field>
			</Field.Group>
		</FormDialog>
	{/if}
{/if}
