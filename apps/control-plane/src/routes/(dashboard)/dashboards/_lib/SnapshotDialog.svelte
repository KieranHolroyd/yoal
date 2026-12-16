<script lang="ts">
	/**
	 * Share a snapshot (D433): freeze what the dashboard shows now into a link that needs no
	 * account, expires, and can be revoked. The link is shown once; the list below holds the
	 * dashboard's links with their status and views.
	 */
	import {
		dashboardSnapshotLifetimes,
		type DashboardPanel,
		type DashboardSnapshotLifetime,
		type QueryVariables
	} from '@yoal/contracts';
	import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
	import LinkIcon from '@lucide/svelte/icons/link';
	import { toast } from '#lib/inbox/toast.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import { errorText } from '#lib/query.js';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import { createSnapshot, keys, listSnapshots, revokeSnapshot } from './api.js';
	import type { ResolvedRange } from './time.js';

	let {
		open = $bindable(false),
		dashboardId,
		title,
		panels,
		range,
		variables
	}: {
		open?: boolean;
		dashboardId: string;
		title: string;
		panels: DashboardPanel[];
		range: ResolvedRange | null;
		variables: QueryVariables;
	} = $props();

	const LIFETIME_LABELS: Record<DashboardSnapshotLifetime, string> = {
		'1h': '1 hour',
		'24h': '24 hours',
		'7d': '7 days',
		'30d': '30 days'
	};

	let expiresIn = $state<DashboardSnapshotLifetime>('24h');
	let snapshotTitle = $state('');
	let link = $state<string | null>(null);

	const client = useQueryClient();
	const list = createQuery(() => ({
		queryKey: keys.snapshots(dashboardId),
		queryFn: ({ signal }) => listSnapshots(dashboardId, signal),
		enabled: open
	}));

	const create = createMutation(() => ({
		mutationFn: () =>
			createSnapshot(dashboardId, {
				range: {
					from: new Date(range!.from).toISOString(),
					to: new Date(range!.to).toISOString()
				},
				variables,
				expiresIn,
				...(snapshotTitle.trim() ? { title: snapshotTitle.trim() } : {})
			}),
		onSuccess: (created) => {
			link = created.url;
			const failed = panels.length - created.snapshot.panelCount;
			if (failed > 0) toast.warning(`${failed} panel(s) could not be frozen.`);
			void client.invalidateQueries({ queryKey: keys.snapshots(dashboardId) });
		},
		onError: (error) => toast.error(errorText(error, 'Could not take the snapshot.'))
	}));

	const revoke = createMutation(() => ({
		mutationFn: (id: string) => revokeSnapshot(dashboardId, id),
		onSuccess: () => {
			toast.success('Link revoked.');
			void client.invalidateQueries({ queryKey: keys.snapshots(dashboardId) });
		},
		onError: (error) => toast.error(errorText(error, 'Could not revoke the link.'))
	}));

	const TONES = { live: 'success', expired: 'neutral', revoked: 'neutral' } as const;
</script>

<Dialog.Root
	bind:open
	onOpenChange={(next) => {
		if (!next) link = null;
	}}
>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Share a snapshot</Dialog.Title>
			<Dialog.Description>
				Freezes what the {panels.length} panel{panels.length === 1 ? '' : 's'} show now, for the current
				time range and variables. Anyone with the link can see that data until it expires or you revoke
				it; they cannot see anything else.
			</Dialog.Description>
		</Dialog.Header>

		{#if link}
			<div class="space-y-2">
				<Label for="snapshot-link">Link (shown only now)</Label>
				<div class="flex gap-2">
					<Input id="snapshot-link" readonly value={link} class="font-mono text-xs" />
					<CopyButton value={link} />
				</div>
			</div>
		{:else}
			<form
				class="space-y-4"
				onsubmit={(event) => {
					event.preventDefault();
					if (range) create.mutate();
				}}
			>
				<div class="grid gap-3 sm:grid-cols-2">
					<div class="space-y-1.5">
						<Label for="snapshot-expiry">Expires after</Label>
						<NativeSelect.Root id="snapshot-expiry" bind:value={expiresIn} class="w-full">
							{#each dashboardSnapshotLifetimes as lifetime (lifetime)}
								<NativeSelect.Option value={lifetime}
									>{LIFETIME_LABELS[lifetime]}</NativeSelect.Option
								>
							{/each}
						</NativeSelect.Root>
					</div>
					<div class="space-y-1.5">
						<Label for="snapshot-title">Title</Label>
						<Input
							id="snapshot-title"
							bind:value={snapshotTitle}
							placeholder={title}
							maxlength={200}
						/>
					</div>
				</div>
				{#if !range}
					<p class="text-sm text-destructive">Pick a valid time range first.</p>
				{/if}
				<Dialog.Footer>
					<Button type="submit" disabled={!range || create.isPending}>
						{#if create.isPending}<Spinner />{:else}<LinkIcon />{/if}Create link
					</Button>
				</Dialog.Footer>
			</form>
		{/if}

		<section class="space-y-2 border-t pt-3" aria-label="Snapshot links">
			<h3 class="text-sm font-medium">Links</h3>
			{#if list.isPending}
				<Spinner class="size-4" />
			{:else if list.error}
				<p class="text-sm text-destructive">{errorText(list.error, 'Could not load the links.')}</p>
			{:else if (list.data ?? []).length === 0}
				<p class="text-sm text-muted-foreground">No links yet.</p>
			{:else}
				<ul class="max-h-60 divide-y overflow-auto text-sm">
					{#each list.data ?? [] as snapshot (snapshot.id)}
						<li class="flex items-center gap-2 py-1.5">
							<div class="min-w-0 flex-1">
								<p class="truncate">{snapshot.title}</p>
								<p class="text-xs text-muted-foreground">
									{snapshot.createdByName ?? 'Someone'} · {formatRelative(snapshot.createdAt)} ·
									{snapshot.views} view{snapshot.views === 1 ? '' : 's'} ·
									{snapshot.status === 'live'
										? `expires ${formatDateTime(snapshot.expiresAt)}`
										: snapshot.status}
								</p>
							</div>
							<Badge variant={TONES[snapshot.status]}>{snapshot.status}</Badge>
							{#if snapshot.status === 'live'}
								<Button
									variant="ghost"
									size="sm"
									disabled={revoke.isPending}
									onclick={() => revoke.mutate(snapshot.id)}>Revoke</Button
								>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	</Dialog.Content>
</Dialog.Root>
