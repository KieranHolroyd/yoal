<script lang="ts">
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SplitIcon from '@lucide/svelte/icons/split';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import XIcon from '@lucide/svelte/icons/x';
	import {
		AI_ALIAS_DEFAULT_CACHE_TTL_SECONDS,
		aiAliasFallbackReasons,
		type AiAliasView
	} from '@yoal/contracts';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import { aliasTargetWarnings, findRoute } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const errors = $derived(
		(form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {}
	);

	const REASONS: Record<string, string> = {
		unavailable: 'Unavailable',
		overloaded: 'Overloaded',
		timeout: 'Timed out',
		rate_limited: 'Rate limited',
		error: 'Any other error'
	};
	const DEFAULT_REASONS = ['unavailable', 'overloaded', 'timeout', 'rate_limited'];

	let open = $state(false);
	let editing = $state<AiAliasView | null>(null);
	let targets = $state<string[]>(['']);
	let reasons = $state<string[]>([...DEFAULT_REASONS]);
	let timeoutSeconds = $state('');
	let cacheEnabled = $state(false);
	let cacheTtlSeconds = $state(String(AI_ALIAS_DEFAULT_CACHE_TTL_SECONDS));
	let key = $state(0);

	function formatTtl(seconds: number): string {
		if (seconds % 3600 === 0) return `${seconds / 3600}h`;
		if (seconds % 60 === 0) return `${seconds / 60}m`;
		return `${seconds}s`;
	}

	function openCreate() {
		editing = null;
		targets = [''];
		reasons = [...DEFAULT_REASONS];
		timeoutSeconds = '';
		cacheEnabled = false;
		cacheTtlSeconds = String(AI_ALIAS_DEFAULT_CACHE_TTL_SECONDS);
		key++;
		open = true;
	}

	function openEdit(row: AiAliasView) {
		editing = row;
		targets = row.targets.map((target) => target.route);
		reasons = [...row.fallbackOn];
		timeoutSeconds = row.timeoutMs ? String(row.timeoutMs / 1000) : '';
		cacheEnabled = row.cache.enabled;
		cacheTtlSeconds = String(row.cache.ttlSeconds);
		key++;
		open = true;
	}

	function move(index: number, by: number) {
		const next = [...targets];
		const [item] = next.splice(index, 1);
		next.splice(index + by, 0, item);
		targets = next;
		key++;
	}

	function removeTarget(index: number) {
		targets = targets.filter((_, i) => i !== index);
		key++;
	}

	/** Large models on CPU in the chain being edited: shown, never blocking (D463). */
	const cpuWarnings = $derived(aliasTargetWarnings(data.choices, targets));

	function toggleReason(reason: string, on: boolean) {
		reasons = on ? [...reasons, reason] : reasons.filter((item) => item !== reason);
	}

	function remove(row: AiAliasView) {
		askConfirm({
			title: `Delete ${row.name}?`,
			description: `Apps calling model “${row.name}” get model_not_found. The targets are not touched.`,
			confirmLabel: 'Delete alias',
			tone: 'danger',
			action: '?/delete',
			fields: { id: row.id, name: row.name }
		});
	}

	const columns: DataColumn<AiAliasView>[] = [
		{ id: 'name', header: 'Alias', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{
			id: 'targets',
			header: 'Tries, in order',
			value: (row) => row.targets.map((target) => target.route).join(' '),
			sortable: false,
			cell: targetsCell
		},
		{
			id: 'fallback',
			header: 'Falls back when',
			value: (row) => row.fallbackOn.join(' '),
			sortable: false,
			cell: fallbackCell,
			class: 'hidden lg:table-cell'
		},
		{
			id: 'cache',
			header: 'Response cache',
			value: (row) => (row.cache.enabled ? row.cache.ttlSeconds : 0),
			cell: cacheCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'updated',
			header: 'Updated',
			value: (row) => row.updatedAt,
			searchable: false,
			descFirst: true,
			cell: updatedCell,
			class: 'hidden xl:table-cell text-sm text-muted-foreground'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];
</script>

<svelte:head>
	<title>AI aliases · Yoal</title>
</svelte:head>

{#snippet nameCell(row: AiAliasView)}
	<span class="font-mono text-sm font-medium">{row.name}</span>
	{#if row.timeoutMs}<span class="block text-xs text-muted-foreground"
			>{row.timeoutMs / 1000}s per try</span
		>{/if}
{/snippet}

{#snippet targetsCell(row: AiAliasView)}
	<div class="flex flex-wrap items-center gap-1">
		{#each row.targets as target, index (index)}
			{#if index > 0}<ArrowRightIcon class="size-3 text-muted-foreground" />{/if}
			{@const warning = findRoute(data.choices, target.route)?.warning}
			<Badge
				variant={warning ? 'warning' : index === 0 ? 'secondary' : 'outline'}
				class="font-mono"
				title={warning}
				>{#if warning}<TriangleAlertIcon />{/if}{target.route}</Badge
			>
		{/each}
	</div>
{/snippet}

{#snippet fallbackCell(row: AiAliasView)}
	<span class="text-sm text-muted-foreground"
		>{row.fallbackOn.map((reason) => REASONS[reason] ?? reason).join(', ')}</span
	>
{/snippet}

{#snippet cacheCell(row: AiAliasView)}
	{#if row.cache.enabled}
		<Badge variant="secondary" class="font-mono">On · {formatTtl(row.cache.ttlSeconds)}</Badge>
	{:else}
		<span class="text-sm text-muted-foreground">Off</span>
	{/if}
{/snippet}

{#snippet updatedCell(row: AiAliasView)}
	{formatRelative(row.updatedAt)}
{/snippet}

{#snippet actionsCell(row: AiAliasView)}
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
		target="page.ai.aliases"
		title="Aliases"
		description="A stable model name for your apps. The gateway tries each target in order and moves to the next one when a target is down, busy or too slow."
	>
		{#if area.enabled && area.can.policies}
			<Button onclick={openCreate}>
				<PlusIcon />
				New alias
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		{#if data.aliases.length === 0}
			<EmptyState
				icon={SplitIcon}
				title="No aliases yet"
				description="For example, “chat” could try your own server first and fall back to a provider model when it is asleep or overloaded. Swap targets later without redeploying apps."
			>
				{#if area.can.policies}
					<Button onclick={openCreate}><PlusIcon />New alias</Button>
				{/if}
			</EmptyState>
		{:else}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="AI aliases"
					rows={data.aliases}
					{columns}
					rowId={(row) => row.id}
					sort={{ id: 'name', desc: false }}
				/>
			</div>
		{/if}
	</AiGate>
</div>

{#if area.can.policies}
	<FormDialog
		bind:open
		icon={SplitIcon}
		title={editing ? `Edit ${editing.name}` : 'New alias'}
		description="Apps call the alias like any other model."
		action={editing ? '?/update' : '?/create'}
		submitLabel={editing ? 'Save' : 'Create alias'}
		size="lg"
	>
		{#if editing}<input type="hidden" name="id" value={editing.id} />{/if}
		<Field.Group>
			{#if !editing}
				<Field.Field data-invalid={errors.name ? true : undefined}>
					<Field.Label for="alias-name">Name</Field.Label>
					<Input id="alias-name" name="name" placeholder="chat" required class="font-mono" />
					{#if errors.name}<Field.Error>{errors.name}</Field.Error>{:else}<Field.Description
							>Lowercase letters, digits, dots and hyphens.</Field.Description
						>{/if}
				</Field.Field>
			{/if}

			<Field.Set data-invalid={errors.targets ? true : undefined}>
				<Field.Legend variant="label">Targets, tried in order</Field.Legend>
				{#key key}
					<ol class="space-y-2">
						{#each targets, index (index)}
							<li class="flex items-center gap-2">
								<span class="w-5 shrink-0 text-right font-mono text-xs text-muted-foreground"
									>{index + 1}</span
								>
								<div class="min-w-0 flex-1">
									<RoutePicker
										id={`alias-target-${index}`}
										name="target"
										bind:value={targets[index]}
										choices={data.choices}
										required
									/>
								</div>
								<input type="hidden" name="weight" value="1" />
								<Button
									variant="ghost"
									size="icon-sm"
									disabled={index === 0}
									onclick={() => move(index, -1)}
									aria-label="Try earlier"
								>
									<ArrowUpIcon />
								</Button>
								<Button
									variant="ghost"
									size="icon-sm"
									disabled={index === targets.length - 1}
									onclick={() => move(index, 1)}
									aria-label="Try later"
								>
									<ArrowDownIcon />
								</Button>
								<Button
									variant="ghost"
									size="icon-sm"
									disabled={targets.length === 1}
									onclick={() => removeTarget(index)}
									aria-label="Remove target"
								>
									<XIcon />
								</Button>
							</li>
						{/each}
					</ol>
				{/key}
				{#if targets.length < 16}
					<Button
						variant="outline"
						size="sm"
						class="w-fit"
						onclick={() => (targets = [...targets, ''])}
					>
						<PlusIcon />
						Add fallback
					</Button>
				{/if}
				{#if errors.targets}<Field.Error>{errors.targets}</Field.Error>{/if}
			</Field.Set>
			{#if cpuWarnings.length > 0}
				<Notice tone="warning" title="Slow on CPU">
					{cpuWarnings.join(' ')} You can still save this alias.
				</Notice>
			{/if}

			<Field.Set>
				<Field.Legend variant="label">Move to the next target when it is</Field.Legend>
				<div class="grid gap-2 sm:grid-cols-2">
					{#each aiAliasFallbackReasons as reason (reason)}
						<Field.Field orientation="horizontal">
							<Checkbox
								id={`reason-${reason}`}
								name="fallbackOn"
								value={reason}
								checked={reasons.includes(reason)}
								onCheckedChange={(on) => toggleReason(reason, on === true)}
							/>
							<Field.Label for={`reason-${reason}`} class="font-normal"
								>{REASONS[reason] ?? reason}</Field.Label
							>
						</Field.Field>
					{/each}
				</div>
			</Field.Set>

			<Field.Field class="sm:max-w-48">
				<Field.Label for="alias-timeout">Timeout per try</Field.Label>
				<Input
					id="alias-timeout"
					name="timeoutSeconds"
					type="number"
					min="0.5"
					max="300"
					step="0.5"
					value={timeoutSeconds}
					placeholder="Gateway default"
				/>
				<Field.Description>Seconds.</Field.Description>
			</Field.Field>

			<Field.Set>
				<Field.Legend variant="label">Exact-match response cache</Field.Legend>
				<input type="hidden" name="cacheEnabled" value={cacheEnabled ? 'true' : 'false'} />
				<Field.Field orientation="horizontal">
					<Checkbox
						id="alias-cache-enabled"
						checked={cacheEnabled}
						onCheckedChange={(on) => (cacheEnabled = on === true)}
					/>
					<Field.Label for="alias-cache-enabled" class="font-normal">
						Cache identical deterministic, non-streaming requests for this organisation
					</Field.Label>
				</Field.Field>
				<Field.Description>
					Applies to requests with temperature 0 (or an integer seed where the upstream honours it),
					embeddings and rerank, with no tools. Entries are never shared across organisations.
				</Field.Description>
				{#if cacheEnabled}
					<Field.Field
						data-invalid={errors['cache.ttlSeconds'] ? true : undefined}
						class="mt-2 sm:max-w-48"
					>
						<Field.Label for="alias-cache-ttl">Cache TTL</Field.Label>
						<Input
							id="alias-cache-ttl"
							name="cacheTtlSeconds"
							type="number"
							min="1"
							max="604800"
							step="1"
							bind:value={cacheTtlSeconds}
							placeholder="300"
						/>
						{#if errors['cache.ttlSeconds']}
							<Field.Error>{errors['cache.ttlSeconds']}</Field.Error>
						{:else}
							<Field.Description>Seconds (1 to 604800).</Field.Description>
						{/if}
					</Field.Field>
				{/if}
			</Field.Set>
		</Field.Group>
	</FormDialog>
{/if}
