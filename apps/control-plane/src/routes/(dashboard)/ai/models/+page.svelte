<script lang="ts">
	import { resolve } from '$app/paths';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import LibraryIcon from '@lucide/svelte/icons/library';
	import PlayIcon from '@lucide/svelte/icons/play';
	import SearchIcon from '@lucide/svelte/icons/search';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import type { AiCatalogueEntryView } from '@yoal/contracts';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatBytes } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import HardwareBadge from '../_lib/HardwareBadge.svelte';
	import { engineLabel, TASK_ORDER, taskLabel } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const area = $derived(data.aiArea);

	let task = $state('all');
	let query = $state('');
	let enabling = $state<AiCatalogueEntryView | null>(null);
	let enableOpen = $state(false);

	const tasks = $derived(
		TASK_ORDER.filter((item) => data.catalogue.some((entry) => entry.tasks.includes(item as never)))
	);
	const shown = $derived(
		data.catalogue.filter((entry) => {
			if (task !== 'all' && !entry.tasks.includes(task as never)) return false;
			const q = query.trim().toLowerCase();
			return (
				!q || `${entry.displayName} ${entry.name} ${entry.description}`.toLowerCase().includes(q)
			);
		})
	);
	const enabledCount = $derived(data.catalogue.filter((entry) => entry.enabled).length);

	const licenceName = (entry: AiCatalogueEntryView) =>
		entry.licence.spdx ?? entry.licence.custom ?? 'Custom licence';
	const commercial: Record<string, { label: string; variant: 'success' | 'warning' | 'danger' }> = {
		yes: { label: 'Commercial use', variant: 'success' },
		conditional: { label: 'Conditions apply', variant: 'warning' },
		no: { label: 'Non-commercial', variant: 'danger' }
	};

	function openEnable(entry: AiCatalogueEntryView) {
		enabling = entry;
		enableOpen = true;
	}

	function removeModel(name: string) {
		askConfirm({
			title: `Remove ${name}?`,
			description: 'Servers already running it keep running; no new servers can start from it.',
			confirmLabel: 'Remove model',
			tone: 'danger',
			action: '?/deleteModel',
			fields: { name }
		});
	}
</script>

<svelte:head>
	<title>AI catalogue · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.ai.models"
		title="Catalogue"
		description="Models Yoal can run, each pinned to an exact revision with checked file hashes and a recorded licence. A platform operator enables them; then anyone with access can start a server."
	/>

	<AiGate {area}>
		<div class="flex flex-wrap items-center gap-3">
			<InputGroup.Root class="max-w-xs bg-card">
				<InputGroup.Input
					placeholder="Search models"
					bind:value={query}
					aria-label="Search models"
				/>
				<InputGroup.Addon><SearchIcon /></InputGroup.Addon>
			</InputGroup.Root>
			<ToggleGroup.Root
				type="single"
				variant="outline"
				size="sm"
				value={task}
				onValueChange={(value) => (task = value || 'all')}
				aria-label="Filter by task"
				class="flex-wrap"
			>
				<ToggleGroup.Item value="all">All</ToggleGroup.Item>
				{#each tasks as item (item)}
					<ToggleGroup.Item value={item}>{taskLabel(item)}</ToggleGroup.Item>
				{/each}
			</ToggleGroup.Root>
			<p class="ml-auto text-sm text-muted-foreground">
				{enabledCount} of {data.catalogue.length} enabled
			</p>
		</div>

		{#if shown.length === 0}
			<EmptyState
				compact
				icon={LibraryIcon}
				title="No models match"
				description="Try another task or search."
			/>
		{:else}
			<div class="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
				{#each shown as entry (entry.id)}
					{@const use = commercial[entry.licence.commercialUse]}
					<Card.Root class="gap-3 py-4 {entry.enabled ? '' : 'bg-muted/30'}">
						<Card.Header class="px-4">
							<Card.Title class="flex items-start justify-between gap-2 text-base">
								<span>{entry.displayName}</span>
								{#if entry.enabled}
									<Badge variant="success" class="shrink-0"><CheckIcon />Enabled</Badge>
								{/if}
							</Card.Title>
							<Card.Description class="font-mono text-xs">{entry.name}</Card.Description>
						</Card.Header>
						<Card.Content class="flex-1 space-y-3 px-4">
							<p class="line-clamp-3 text-sm text-muted-foreground">{entry.description}</p>
							<div class="flex flex-wrap items-center gap-1">
								{#each entry.tasks as item (item)}<Badge variant="secondary"
										>{taskLabel(item)}</Badge
									>{/each}
								<HardwareBadge hardware={entry.hardware} class="ml-auto" />
							</div>
							<dl class="grid grid-cols-3 gap-2 text-xs">
								<div>
									<dt class="text-muted-foreground">Engine</dt>
									<dd>{engineLabel(entry.engine)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Weights</dt>
									<dd class="tabular-nums">{formatBytes(entry.bytes)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Memory</dt>
									<dd class="tabular-nums">
										{entry.profile.recommendedMemoryMb ?? entry.profile.minMemoryMb} MB
									</dd>
								</div>
							</dl>
							{#if entry.benchmarkNote}
								<p class="rounded-md bg-muted/60 px-2 py-1.5 text-xs text-muted-foreground">
									{entry.benchmarkNote}
								</p>
							{/if}
						</Card.Content>
						<Card.Footer class="flex items-center justify-between gap-2 border-t px-4 pt-3">
							<!-- eslint-disable svelte/no-navigation-without-resolve -- external licence page -->
							<a
								href={entry.licence.url}
								target="_blank"
								rel="noreferrer"
								class="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
							>
								<span class="truncate">{licenceName(entry)}</span>
								{#if use}<Badge variant={use.variant} class="shrink-0">{use.label}</Badge>{/if}
								<ExternalLinkIcon class="size-3 shrink-0" />
							</a>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
							{#if entry.enabled}
								{#if area.can.createServer}
									<Button
										size="sm"
										variant="outline"
										href={`${resolve('/(dashboard)/ai/servers')}?new=1&model=${encodeURIComponent(entry.name)}`}
									>
										<PlayIcon />
										Start
									</Button>
								{/if}
							{:else if area.can.catalogue}
								<Button size="sm" onclick={() => openEnable(entry)}>Enable</Button>
							{/if}
						</Card.Footer>
					</Card.Root>
				{/each}
			</div>
		{/if}

		<Panel title="Your models" icon={LibraryIcon} count={data.orgModels.length} flush>
			{#if data.orgModels.length === 0}
				<p class="px-4 py-4 text-sm text-muted-foreground">
					Register your own model — a Hugging Face repository at a commit, a registry artifact or
					weights in one of your buckets — with <code class="font-mono">yoal ai models create</code> or
					the REST API. It is only visible to this organisation.
				</p>
			{:else}
				<ul class="divide-y">
					{#each data.orgModels as model (model.id)}
						<li class="flex items-center gap-3 px-4 py-3">
							<div class="min-w-0 flex-1">
								<p class="font-mono text-sm font-medium">{model.name}</p>
								<p class="text-xs text-muted-foreground">
									{model.tasks.map(taskLabel).join(', ')} · {engineLabel(model.engine)} · {formatBytes(
										model.bytes
									)} · {model.source.kind}
								</p>
							</div>
							<HardwareBadge hardware={model.hardware} />
							<Badge variant={model.status === 'ready' ? 'success' : 'secondary'}
								>{model.status}</Badge
							>
							{#if area.can.providers}
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`Remove ${model.name}`}
									onclick={() => removeModel(model.name)}
								>
									<Trash2Icon />
								</Button>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</Panel>
	</AiGate>
</div>

{#if enabling}
	<FormDialog
		bind:open={enableOpen}
		icon={LibraryIcon}
		title={`Enable ${enabling.displayName}`}
		description="Every organisation on this install can then start servers from it. Your acceptance of the licence is recorded in the audit log."
		action="?/enable"
		submitLabel="Accept licence and enable"
	>
		<input type="hidden" name="id" value={enabling.id} />
		<Field.Group>
			<div class="space-y-1 rounded-md border p-3 text-sm">
				<p class="font-medium">{licenceName(enabling)}</p>
				<!-- eslint-disable svelte/no-navigation-without-resolve -- external licence page -->
				<a
					href={enabling.licence.url}
					target="_blank"
					rel="noreferrer"
					class="text-xs text-muted-foreground underline">Read the full licence</a
				>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
				{#if enabling.licence.attribution}
					<p class="text-xs text-muted-foreground">
						Attribution required: {enabling.licence.attribution}
					</p>
				{/if}
				{#if enabling.licence.gated}
					<p class="text-xs text-muted-foreground">
						Gated on Hugging Face: nodes need an access token to fetch it.
					</p>
				{/if}
			</div>
			{#if enabling.licence.conditions.length > 0}
				<Field.Set>
					<Field.Legend variant="label">Confirm each condition</Field.Legend>
					{#each enabling.licence.conditions as condition, index (condition)}
						<Field.Field orientation="horizontal">
							<Checkbox id={`cond-${index}`} name="condition" value={condition} required />
							<Field.Label for={`cond-${index}`} class="font-normal">{condition}</Field.Label>
						</Field.Field>
					{/each}
				</Field.Set>
			{/if}
		</Field.Group>
	</FormDialog>
{/if}
