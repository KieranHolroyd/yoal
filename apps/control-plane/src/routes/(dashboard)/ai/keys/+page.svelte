<script lang="ts">
	import { page } from '$app/state';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SearchIcon from '@lucide/svelte/icons/search';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import SecretDialog from '#lib/components/yoal/SecretDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatDate, formatRelative } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import GatewayUrl from '../_lib/GatewayUrl.svelte';
	import Snippets from '../_lib/Snippets.svelte';
	import { compact, routeGroups } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	interface KeyResult {
		fieldErrors?: Record<string, string>;
		createdKey?: string;
		createdKeyName?: string;
	}

	let { data, form }: PageProps = $props();
	const area = $derived(data.aiArea);
	const result = $derived(form as KeyResult | null);
	const errors = $derived(result?.fieldErrors ?? {});

	let createOpen = $state(page.url.searchParams.get('new') === '1');
	let secretOpen = $state(false);
	let showRevoked = $state(false);
	let query = $state('');
	let scope = $state<'all' | 'some'>('all');

	$effect(() => {
		if (result?.createdKey) secretOpen = true;
	});

	const groups = $derived(routeGroups(data.choices));
	const rows = $derived(data.keys.filter((key) => showRevoked || !key.revokedAt));
	const revokedCount = $derived(data.keys.filter((key) => key.revokedAt).length);
	const firstRoute = $derived(groups[0]?.items[0]?.route ?? 'yoal/nsfw');
	const gateways = $derived(Math.max(1, data.gatewayCount));
	/** Concurrency is enforced per gateway at limit / N (D460). */
	const perGateway = (limit: number) => Math.max(1, Math.floor(limit / gateways));

	type Row = PageProps['data']['keys'][number];

	function keyStatus(row: Row): { status: string; tone: 'success' | 'neutral' | 'warning' } {
		if (row.revokedAt) return { status: 'revoked', tone: 'neutral' };
		if (row.expiresAt && row.expiresAt < Date.now()) return { status: 'expired', tone: 'warning' };
		return { status: 'active', tone: 'success' };
	}

	const columns: DataColumn<Row>[] = [
		{ id: 'name', header: 'Key', value: (row) => row.name, cell: nameCell, class: 'pl-4' },
		{ id: 'status', header: 'Status', value: (row) => keyStatus(row).status, cell: statusCell },
		{
			id: 'models',
			header: 'Models',
			value: (row) => row.models.join(' '),
			sortable: false,
			cell: modelsCell,
			class: 'hidden md:table-cell'
		},
		{
			id: 'limits',
			header: 'Limits',
			value: (row) => row.limits.rpm,
			searchable: false,
			cell: limitsCell,
			class: 'hidden lg:table-cell font-mono text-xs tabular-nums'
		},
		{
			id: 'lastUsed',
			header: 'Last used',
			value: (row) => row.lastUsedAt ?? 0,
			searchable: false,
			descFirst: true,
			cell: lastUsedCell,
			class: 'hidden sm:table-cell text-sm text-muted-foreground'
		},
		{ id: 'actions', header: '', srHeader: 'Actions', cell: actionsCell, class: 'w-0 pr-4' }
	];

	function revoke(row: Row) {
		askConfirm({
			title: `Revoke ${row.name}?`,
			description:
				'Every app using this key starts getting 401 within a few seconds. Keys made for attached projects are re-minted on their next deploy.',
			confirmLabel: 'Revoke key',
			tone: 'danger',
			action: '?/revoke',
			fields: { id: row.id, name: row.name }
		});
	}
</script>

<svelte:head>
	<title>AI keys · Yoal</title>
</svelte:head>

{#snippet nameCell(row: Row)}
	<span class="block truncate text-sm font-medium">{row.name}</span>
	<span class="block font-mono text-xs text-muted-foreground">{row.start}…</span>
{/snippet}

{#snippet statusCell(row: Row)}
	{@const state = keyStatus(row)}
	<StatusBadge status={state.status} tone={state.tone} />
	{#if row.expiresAt && !row.revokedAt}
		<span class="block text-xs text-muted-foreground">until {formatDate(row.expiresAt)}</span>
	{/if}
{/snippet}

{#snippet modelsCell(row: Row)}
	<div class="flex max-w-72 flex-wrap gap-1">
		{#if row.models.length === 0 || row.models.includes('*')}
			<Badge variant="outline">All models</Badge>
		{:else}
			{#each row.models.slice(0, 4) as model (model)}<Badge variant="secondary" class="font-mono"
					>{model}</Badge
				>{/each}
			{#if row.models.length > 4}<Badge variant="outline">+{row.models.length - 4}</Badge>{/if}
		{/if}
	</div>
{/snippet}

{#snippet limitsCell(row: Row)}
	<span>{compact(row.limits.rpm)} req/min · {compact(row.limits.tpm)} tok/min</span>
	{#if gateways > 1}
		<span
			class="block text-muted-foreground"
			title="Concurrency is enforced on each gateway separately: {row.limits
				.maxConcurrency} ÷ {gateways} gateways"
			>{perGateway(row.limits.maxConcurrency)} in flight per gateway</span
		>
	{:else}
		<span class="block text-muted-foreground">{row.limits.maxConcurrency} in flight</span>
	{/if}
	{#if row.limits.dailyTokenBudget}
		<span class="block text-muted-foreground"
			>{compact(row.limits.dailyTokenBudget)} tokens/day</span
		>
	{/if}
{/snippet}

{#snippet lastUsedCell(row: Row)}
	{row.lastUsedAt ? formatRelative(row.lastUsedAt) : 'Never'}
{/snippet}

{#snippet actionsCell(row: Row)}
	{#if area.can.keys && !row.revokedAt}
		<RowMenu label={`Actions for ${row.name}`}>
			<DropdownMenu.Item variant="destructive" onclick={() => revoke(row)}>
				<Trash2Icon />
				Revoke
			</DropdownMenu.Item>
		</RowMenu>
	{/if}
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.keys"
		title="Keys"
		description="Keys apps use to call the gateway. Each one can be limited to certain models, a request rate and a daily token budget."
	>
		{#if area.enabled && area.can.keys}
			<Button onclick={() => (createOpen = true)}>
				<PlusIcon />
				New key
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		<GatewayUrl url={area.gatewayBaseUrl} />

		{#if data.keys.length === 0}
			<EmptyState
				icon={KeyRoundIcon}
				title="No keys yet"
				description="Make a key, then use it as the API key in any OpenAI SDK with the gateway URL above. Projects you attach to the gateway get one automatically."
			>
				{#if area.can.keys}
					<Button onclick={() => (createOpen = true)}><PlusIcon />New key</Button>
				{/if}
			</EmptyState>
		{:else}
			{#if gateways > 1}
				<Notice tone="info" title="Limits across {gateways} gateways">
					Requests and tokens per minute are shared: each gateway counts the others' traffic, synced
					every couple of seconds, against the full limit. If a gateway loses touch with the control
					plane it falls back to its share (limit ÷ {gateways}). Concurrency is per gateway: each
					allows the key's in-flight limit ÷ {gateways}.
				</Notice>
			{/if}
			<div class="flex flex-wrap items-center justify-between gap-3">
				<InputGroup.Root class="max-w-xs bg-card">
					<InputGroup.Input placeholder="Search keys" bind:value={query} aria-label="Search keys" />
					<InputGroup.Addon><SearchIcon /></InputGroup.Addon>
				</InputGroup.Root>
				{#if revokedCount > 0}
					<Field.Field orientation="horizontal" class="w-auto">
						<Switch id="show-revoked" bind:checked={showRevoked} />
						<Field.Label for="show-revoked" class="font-normal"
							>Show {revokedCount} revoked</Field.Label
						>
					</Field.Field>
				{/if}
			</div>
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="AI keys"
					{rows}
					{columns}
					rowId={(row) => row.id}
					search={query.trim()}
					sort={{ id: 'lastUsed', desc: true }}
				/>
			</div>
		{/if}
	</AiGate>
</div>

{#if area.can.keys}
	<FormDialog
		bind:open={createOpen}
		icon={KeyRoundIcon}
		title="New key"
		description="The key is shown once. Store it in your app's secrets."
		action="?/create"
		submitLabel="Create key"
		size="lg"
	>
		<Field.Group>
			<Field.Field data-invalid={errors.name ? true : undefined}>
				<Field.Label for="key-name">Name</Field.Label>
				<Input id="key-name" name="name" placeholder="checkout-service" required maxlength={100} />
				{#if errors.name}<Field.Error>{errors.name}</Field.Error>{/if}
			</Field.Field>

			<Field.Field data-invalid={errors.models ? true : undefined}>
				<Field.Label for="key-scope">Models</Field.Label>
				<NativeSelect.Root id="key-scope" name="scope" bind:value={scope} class="w-full">
					<NativeSelect.Option value="all"
						>Every model this organisation can call</NativeSelect.Option
					>
					<NativeSelect.Option value="some">Only the models I pick</NativeSelect.Option>
				</NativeSelect.Root>
				{#if scope === 'some'}
					<div class="max-h-64 space-y-3 overflow-y-auto rounded-md border p-3">
						<Field.Field orientation="horizontal">
							<Checkbox id="route-shared-all" name="models" value="yoal/*" />
							<Field.Label for="route-shared-all" class="font-normal">
								All shared models <span class="font-mono text-xs text-muted-foreground">yoal/*</span
								>
							</Field.Label>
						</Field.Field>
						{#each groups as group (group.label)}
							<div class="space-y-2">
								<p class="text-xs font-medium text-muted-foreground">{group.label}</p>
								{#each group.items as item (item.route)}
									<Field.Field orientation="horizontal">
										<Checkbox id={`route-${item.route}`} name="models" value={item.route} />
										<Field.Label for={`route-${item.route}`} class="min-w-0 font-normal">
											<span class="font-mono text-sm">{item.route}</span>
											<span class="truncate text-xs text-muted-foreground">{item.note}</span>
										</Field.Label>
									</Field.Field>
								{/each}
							</div>
						{/each}
					</div>
				{/if}
				{#if errors.models}<Field.Error>{errors.models}</Field.Error>{/if}
			</Field.Field>

			<div class="grid gap-4 sm:grid-cols-3">
				<Field.Field>
					<Field.Label for="key-rpm">Requests / min</Field.Label>
					<Input id="key-rpm" name="rpm" type="number" min="1" max="100000" placeholder="60" />
				</Field.Field>
				<Field.Field>
					<Field.Label for="key-tpm">Tokens / min</Field.Label>
					<Input id="key-tpm" name="tpm" type="number" min="100" placeholder="100000" />
				</Field.Field>
				<Field.Field>
					<Field.Label for="key-budget">Tokens / day</Field.Label>
					<Input
						id="key-budget"
						name="dailyTokenBudget"
						type="number"
						min="1"
						placeholder="No cap"
					/>
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="key-expiry">Expires</Field.Label>
					<NativeSelect.Root id="key-expiry" name="expiresDays" class="w-full">
						<NativeSelect.Option value="">Never</NativeSelect.Option>
						<NativeSelect.Option value="30">In 30 days</NativeSelect.Option>
						<NativeSelect.Option value="90">In 90 days</NativeSelect.Option>
						<NativeSelect.Option value="365">In a year</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>
				<Field.Field data-invalid={errors.allowedCidrs ? true : undefined}>
					<Field.Label for="key-cidrs">Allowed IPs</Field.Label>
					<Textarea
						id="key-cidrs"
						name="allowedCidrs"
						rows={2}
						placeholder="Any address"
						class="font-mono text-xs"
					/>
					{#if errors.allowedCidrs}<Field.Error>{errors.allowedCidrs}</Field.Error
						>{:else}<Field.Description>CIDRs, one per line.</Field.Description>{/if}
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}

{#if result?.createdKey}
	<SecretDialog
		bind:open={secretOpen}
		title={`${result.createdKeyName ?? 'Key'} created`}
		description="Copy it now; it is not shown again. Use it as the API key with the gateway URL."
		value={result.createdKey}
	>
		<Snippets
			input={{ baseUrl: area.gatewayBaseUrl, model: firstRoute, task: 'chat', prompt: 'Hello!' }}
		/>
	</SecretDialog>
{/if}
