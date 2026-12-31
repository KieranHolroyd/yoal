<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import AtSignIcon from '@lucide/svelte/icons/at-sign';
	import ForwardIcon from '@lucide/svelte/icons/forward';
	import LifeBuoyIcon from '@lucide/svelte/icons/life-buoy';
	import MailOpenIcon from '@lucide/svelte/icons/mail-open';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PowerIcon from '@lucide/svelte/icons/power';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import NotSetUp from '../_lib/NotSetUp.svelte';
	import AddressFields from './AddressFields.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	/** The add and edit dialogs share `form`, so what one got wrong is not shown on opening the other. */
	let answered = $state.raw<unknown>(null);
	const errors = $derived(
		form === answered
			? {}
			: ((form as { fieldErrors?: Record<string, string> } | null)?.fieldErrors ?? {})
	);
	const area = $derived(data.emailArea);
	const canEdit = $derived(area.can.update && area.enabled);

	let addOpen = $state(false);
	let catchAll = $state(false);
	let editOpen = $state(false);
	let editing = $state<Row | null>(null);

	type Row = PageProps['data']['routes'][number];
	const columns: DataColumn<Row>[] = [
		{
			id: 'address',
			header: 'Address',
			value: (row) => row.address,
			cell: addressCell,
			class: 'pl-4'
		},
		{ id: 'actions-taken', header: 'Mail goes to', cell: actionsTakenCell },
		{ id: 'status', header: 'Status', value: (row) => status(row).label, cell: statusCell },
		{
			id: 'last',
			header: 'Last received',
			value: (row) => row.lastReceivedAt,
			searchable: false,
			descFirst: true,
			cell: lastCell,
			class: 'hidden text-xs text-muted-foreground md:table-cell'
		},
		{ id: 'menu', header: '', srHeader: 'Actions', cell: menuCell, class: 'w-0 pr-4' }
	];

	function status(row: Row) {
		if (!row.enabled) return { label: 'Off', tone: 'neutral' as const };
		if (!row.receiving) return { label: 'Domain not receiving', tone: 'warning' as const };
		if (!row.keep && !row.forwardTo.some((target) => target.status === 'verified'))
			return { label: 'Waiting for confirmation', tone: 'warning' as const };
		return { label: 'Receiving', tone: 'success' as const };
	}

	/** Domains with addresses whose mail does not come to Yoal yet. */
	const silent = $derived([
		...new Set(data.routes.filter((row) => !row.receiving).map((row) => row.domain))
	]);

	function add() {
		answered = form;
		addOpen = true;
	}

	function edit(row: Row) {
		answered = form;
		editing = row;
		editOpen = true;
	}

	function remove(row: Row) {
		askConfirm({
			title: `Delete ${row.address}?`,
			description: row.catchAll
				? 'Mail to addresses that are not set up is refused again. Mail already in the inbox stays until it expires.'
				: 'Mail to it is refused, or goes to the catch-all if the domain has one. Mail already in the inbox stays until it expires.',
			confirmLabel: 'Delete address',
			tone: 'danger',
			action: '?/delete',
			fields: { id: row.id }
		});
	}

	function filterDomain(name: string) {
		const base = resolve('/(dashboard)/email/addresses');
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route, only the query changes
		void goto(name ? `${base}?domain=${encodeURIComponent(name)}` : base);
	}
</script>

<svelte:head>
	<title>Addresses · Email · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.email.addresses"
		eyebrow="Email"
		title="Addresses"
		description="The addresses that receive mail on your domains. Keep their mail in the inbox, forward it, or both."
	>
		{#if canEdit && !data.denied && data.domains.length > 0}
			<Button onclick={add}><PlusIcon />Add address</Button>
		{/if}
	</PageHeader>

	{#if !area.configured}
		<NotSetUp platformAdmin={area.can.platform} />
	{/if}

	{#if data.denied}
		<EmptyState
			icon={ShieldAlertIcon}
			title="Addresses are not visible"
			description="This account does not have the email:read permission."
		/>
	{:else if data.domains.length === 0}
		<EmptyState
			icon={AtSignIcon}
			title="Add a domain first"
			description="Addresses live on an email domain you have verified."
		>
			<Button href={resolve('/(dashboard)/email/domains')}>Go to Domains</Button>
		</EmptyState>
	{:else}
		{#if silent.length > 0}
			<Notice tone="warning" title="Receiving is off">
				No mail arrives for
				{#each silent as name, index (name)}{index > 0 ? ', ' : ''}<a
						href={resolve('/(dashboard)/email/domains/[name]', { name })}
						class="font-mono underline underline-offset-4">{name}</a
					>{/each} until you turn on receiving on the domain's page.
			</Notice>
		{/if}

		{#if data.domains.length > 1}
			<NativeSelect.Root
				value={data.domain ?? ''}
				onchange={(event) => filterDomain(event.currentTarget.value)}
				aria-label="Filter by domain"
			>
				<NativeSelect.Option value="">All domains</NativeSelect.Option>
				{#each data.domains as domain (domain.name)}
					<NativeSelect.Option value={domain.name}>{domain.name}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
		{/if}

		{#if data.routes.length === 0}
			<EmptyState
				icon={AtSignIcon}
				title="No addresses yet"
				description="Add one such as sales@{data.domain ??
					data.domains[0]!.name}, or a catch-all for everything on the domain."
			>
				{#if canEdit}
					<Button onclick={add}><PlusIcon />Add address</Button>
				{/if}
			</EmptyState>
		{:else}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable
					label="Receiving addresses"
					rows={data.routes}
					{columns}
					rowId={(row) => row.id}
				/>
			</div>
		{/if}
	{/if}
</div>

{#if canEdit && data.domains.length > 0}
	<FormDialog
		bind:open={addOpen}
		icon={AtSignIcon}
		title="Add an address"
		description="Mail to name+anything goes to the same address as name."
		action="?/create"
		submitLabel="Add address"
	>
		<Field.Group>
			<Field.Field data-invalid={errors.address ? true : undefined}>
				<Field.Label for="address-local">Address</Field.Label>
				<div class="grid grid-cols-[1fr_auto_1.3fr] items-center gap-2">
					<Input
						id="address-local"
						name="localPart"
						placeholder={catchAll ? 'anything else' : 'sales'}
						required={!catchAll}
						disabled={catchAll}
						autocapitalize="off"
						spellcheck="false"
						class="min-w-0 font-mono text-sm"
						aria-invalid={errors.address ? 'true' : undefined}
					/>
					<span class="text-muted-foreground" aria-hidden="true">@</span>
					<NativeSelect.Root
						name="domain"
						value={data.domain ?? data.domains[0]!.name}
						aria-label="Domain"
						class="w-full"
					>
						{#each data.domains as domain (domain.name)}
							<NativeSelect.Option value={domain.name}>{domain.name}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</div>
				{#if errors.address}<Field.Error>{errors.address}</Field.Error>{/if}
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Checkbox id="address-catch-all" name="catchAll" bind:checked={catchAll} />
				<Field.Content>
					<Field.Label for="address-catch-all">Catch-all</Field.Label>
					<Field.Description>
						Takes mail to every address on the domain that isn't set up. Expect more spam.
					</Field.Description>
				</Field.Content>
			</Field.Field>
			<AddressFields prefix="add" canForward={area.can.inbox} {errors} />
		</Field.Group>
	</FormDialog>

	<FormDialog
		bind:open={editOpen}
		icon={AtSignIcon}
		title={editing ? `Edit ${editing.address}` : 'Edit address'}
		action="?/update"
		submitLabel="Save"
	>
		{#if editing}
			{#key editing.id}
				<input type="hidden" name="id" value={editing.id} />
				<Field.Group>
					<AddressFields
						prefix="edit"
						keep={editing.keep}
						forwardTo={editing.forwardTo.map((target) => target.address)}
						description={editing.description}
						canForward={area.can.inbox}
						{errors}
					/>
				</Field.Group>
			{/key}
		{/if}
	</FormDialog>
{/if}

{#snippet addressCell(row: Row)}
	<div class="min-w-0">
		<span class="font-mono text-sm">{row.address}</span>
		{#if row.catchAll || row.description}
			<p class="truncate text-xs text-muted-foreground">
				{[row.catchAll ? 'Catch-all' : '', row.description].filter(Boolean).join(' · ')}
			</p>
		{/if}
	</div>
{/snippet}

{#snippet actionsTakenCell(row: Row)}
	<ul class="space-y-1 text-xs">
		{#if row.keep}
			<li class="flex items-center gap-1.5">
				<MailOpenIcon class="size-3.5 text-muted-foreground" aria-hidden="true" />Inbox
			</li>
		{/if}
		{#each row.forwardTo as target (target.address)}
			<li class="flex flex-wrap items-center gap-1.5">
				<ForwardIcon class="size-3.5 text-muted-foreground" aria-hidden="true" />
				<span class="font-mono">{target.address}</span>
				{#if target.status === 'pending'}
					<StatusBadge status="pending" label="Not confirmed" tone="warning" />
				{:else if target.status === 'suppressed'}
					<a href={resolve('/(dashboard)/email/suppressions')}
						><StatusBadge status="suppressed" label="Suppressed" tone="danger" /></a
					>
				{/if}
			</li>
		{/each}
	</ul>
{/snippet}

{#snippet statusCell(row: Row)}
	{@const state = status(row)}
	<StatusBadge status={state.label} label={state.label} tone={state.tone} />
{/snippet}

{#snippet lastCell(row: Row)}
	{#if row.lastReceivedAt}
		<time datetime={row.lastReceivedAt} title={formatDateTime(row.lastReceivedAt)}
			>{formatRelative(row.lastReceivedAt)}</time
		>
	{:else}
		Never
	{/if}
{/snippet}

{#snippet menuCell(row: Row)}
	{#if canEdit || area.can.inbox}
		<RowMenu label="Actions for {row.address}">
			{#if area.can.inbox && !row.catchAll}
				<DropdownMenu.Item
					onSelect={() =>
						// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route plus a query
						goto(`${resolve('/(dashboard)/email/inbox')}?q=${encodeURIComponent(row.address)}`)}
				>
					<MailOpenIcon />Show its mail
				</DropdownMenu.Item>
			{/if}
			{#if !row.catchAll}
				<DropdownMenu.Item
					onSelect={() =>
						// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route plus a query
						goto(
							`${resolve('/(dashboard)/email/troubleshoot')}?address=${encodeURIComponent(row.address)}`
						)}
				>
					<LifeBuoyIcon />Troubleshoot
				</DropdownMenu.Item>
			{/if}
			{#if canEdit}
				<DropdownMenu.Item onSelect={() => edit(row)}><PencilIcon />Edit</DropdownMenu.Item>
				{#each row.forwardTo.filter((target) => target.status === 'pending') as target (target.address)}
					<DropdownMenu.Item onSelect={() => runAction('?/resend', { address: target.address })}>
						<RefreshCwIcon /><span class="truncate">Resend link to {target.address}</span>
					</DropdownMenu.Item>
				{/each}
				<DropdownMenu.Item
					onSelect={() =>
						runAction('?/enabled', { id: row.id, enabled: row.enabled ? '' : 'true' })}
				>
					<PowerIcon />{row.enabled ? 'Turn off' : 'Turn on'}
				</DropdownMenu.Item>
				<DropdownMenu.Separator />
				<DropdownMenu.Item variant="destructive" onSelect={() => remove(row)}>
					<TrashIcon />Delete
				</DropdownMenu.Item>
			{/if}
		</RowMenu>
	{/if}
{/snippet}
