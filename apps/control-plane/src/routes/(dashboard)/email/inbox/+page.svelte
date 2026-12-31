<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import ForwardIcon from '@lucide/svelte/icons/forward';
	import MailOpenIcon from '@lucide/svelte/icons/mail-open';
	import PaperclipIcon from '@lucide/svelte/icons/paperclip';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import XIcon from '@lucide/svelte/icons/x';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import { formatBytes, formatDateTime, formatRelative } from '../../_lib/format.js';
	import NotSetUp from '../_lib/NotSetUp.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const area = $derived(data.emailArea);
	const inbox = $derived(data.inbox);
	const filtered = $derived(data.filters.q !== '' || data.filters.unread);

	let q = $state('');
	$effect.pre(() => {
		q = data.filters.q;
	});

	const base = resolve('/(dashboard)/email/inbox');
	function apply(next: { q?: string; unread?: boolean; before?: string }) {
		const params: string[] = [];
		const search = next.q ?? q.trim();
		if (search) params.push(`q=${encodeURIComponent(search)}`);
		if (next.unread ?? data.filters.unread) params.push('unread=1');
		if (next.before) params.push(`before=${encodeURIComponent(next.before)}`);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route, only the query changes
		void goto(params.length ? `${base}?${params.join('&')}` : base);
	}

	type Row = NonNullable<PageProps['data']['inbox']>['messages'][number];
	const columns: DataColumn<Row>[] = [
		{ id: 'from', header: 'From', cell: fromCell, class: 'w-56 max-w-56 pl-4' },
		{ id: 'subject', header: 'Message', cell: subjectCell },
		{
			id: 'to',
			header: 'To',
			cell: toCell,
			class: 'hidden max-w-56 font-mono text-xs lg:table-cell'
		},
		{
			id: 'received',
			header: 'Received',
			cell: receivedCell,
			class: 'pr-4 text-xs whitespace-nowrap text-muted-foreground'
		}
	];
</script>

<svelte:head>
	<title>Inbox · Email · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.email.inbox"
		eyebrow="Email"
		title="Inbox"
		description="Mail sent to your addresses, newest first."
	>
		{#if inbox}
			<Button variant="outline" onclick={() => invalidateAll()}><RefreshCwIcon />Refresh</Button>
		{/if}
	</PageHeader>

	{#if !area.configured}
		<NotSetUp platformAdmin={area.can.platform} />
	{/if}

	{#if !inbox}
		<EmptyState
			icon={ShieldAlertIcon}
			title="The inbox is not visible"
			description="Reading received mail needs the email:inbox permission. Owners and admins have it."
		/>
	{:else}
		{#if inbox.usedBytes >= inbox.limitBytes}
			<Notice tone="danger" title="The inbox is full">
				New mail is turned away for now, and senders keep trying for a few days. Delete messages to
				make room.
			</Notice>
		{/if}

		<form
			class="flex flex-wrap items-center gap-3"
			onsubmit={(event) => {
				event.preventDefault();
				apply({});
			}}
		>
			<InputGroup.Root class="max-w-sm bg-card">
				<InputGroup.Input
					name="q"
					type="search"
					placeholder="Sender, subject or address"
					bind:value={q}
					aria-label="Search by sender, subject or address"
					autocapitalize="off"
					spellcheck="false"
				/>
				<InputGroup.Addon><SearchIcon /></InputGroup.Addon>
			</InputGroup.Root>
			<Button type="submit" variant="outline">Search</Button>
			<Button
				variant={data.filters.unread ? 'secondary' : 'outline'}
				aria-pressed={data.filters.unread}
				onclick={() => apply({ unread: !data.filters.unread })}
				>Unread{inbox.unread > 0 ? ` (${inbox.unread.toLocaleString('en')})` : ''}</Button
			>
			{#if filtered}
				<Button variant="ghost" onclick={() => apply({ q: '', unread: false })}
					><XIcon />Clear</Button
				>
			{/if}
		</form>

		{#if inbox.messages.length === 0}
			<EmptyState
				icon={MailOpenIcon}
				title={filtered
					? 'No matching mail'
					: data.filters.before
						? 'No older mail'
						: 'No mail yet'}
				description={filtered
					? 'Try another sender, subject or address.'
					: 'Mail shows here once a domain receives and one of its addresses gets a message.'}
			>
				{#if !filtered && !data.filters.before}
					<Button variant="outline" href={resolve('/(dashboard)/email/addresses')}
						>Go to Addresses</Button
					>
					<Button variant="outline" href={resolve('/(dashboard)/email/troubleshoot')}
						>Find out why</Button
					>
				{/if}
			</EmptyState>
		{:else}
			<div class="overflow-hidden rounded-xl border bg-card shadow-xs">
				<DataTable label="Received mail" rows={inbox.messages} {columns} rowId={(row) => row.id} />
			</div>
		{/if}

		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-xs text-muted-foreground">
				{formatBytes(inbox.usedBytes)} of {formatBytes(inbox.limitBytes)} used. Mail is deleted after
				{inbox.retentionDays} days.
			</p>
			<div class="flex gap-2">
				{#if data.filters.before}
					<Button variant="outline" size="sm" onclick={() => apply({ before: '' })}>
						<ChevronLeftIcon />Newest
					</Button>
				{/if}
				{#if inbox.nextBefore}
					<Button
						variant="outline"
						size="sm"
						onclick={() => apply({ before: inbox.nextBefore ?? '' })}
					>
						Older<ChevronRightIcon />
					</Button>
				{/if}
			</div>
		</div>
	{/if}
</div>

{#snippet fromCell(row: Row)}
	<span class="flex items-center gap-2">
		<span
			class="size-2 shrink-0 rounded-full {row.read ? 'bg-transparent' : 'bg-brand'}"
			aria-hidden="true"
		></span>
		<span class="truncate text-sm {row.read ? '' : 'font-semibold'}" title={row.from}
			>{row.fromName || row.from || 'Unknown sender'}</span
		>
		{#if !row.read}<span class="sr-only">(unread)</span>{/if}
	</span>
{/snippet}

{#snippet subjectCell(row: Row)}
	<div class="max-w-xl min-w-0">
		<div class="flex items-center gap-2">
			<a
				href={resolve('/(dashboard)/email/inbox/[id]', { id: row.id })}
				class="block truncate text-sm underline-offset-4 group-hover:underline {row.read
					? ''
					: 'font-semibold'}">{row.subject || '(no subject)'}</a
			>
			{#if row.spam}<Badge variant="destructive">Suspicious</Badge>{/if}
			{#if row.attachments > 0}
				<PaperclipIcon
					class="size-3.5 shrink-0 text-muted-foreground"
					aria-label="{row.attachments} attached"
				/>
			{/if}
			{#if row.forwardedTo.length > 0}
				<ForwardIcon class="size-3.5 shrink-0 text-muted-foreground" aria-label="Forwarded" />
			{/if}
		</div>
		{#if row.snippet}
			<p class="truncate text-xs text-muted-foreground">{row.snippet}</p>
		{/if}
	</div>
{/snippet}

{#snippet toCell(row: Row)}
	<span class="block truncate" title={row.recipient}>{row.recipient}</span>
{/snippet}

{#snippet receivedCell(row: Row)}
	<time datetime={row.receivedAt} title={formatDateTime(row.receivedAt)}
		>{formatRelative(row.receivedAt)}</time
	>
{/snippet}
