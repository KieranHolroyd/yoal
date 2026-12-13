<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import Building2Icon from '@lucide/svelte/icons/building-2';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import UsersIcon from '@lucide/svelte/icons/users';
	import XIcon from '@lucide/svelte/icons/x';
	import { toast } from '#lib/inbox/toast.js';
	import { Badge, type BadgeVariant } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import CreateOrgDialog from '#lib/components/yoal/CreateOrgDialog.svelte';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import Panel from '../../_lib/Panel.svelte';
	import { formatDate } from '../../_lib/format.js';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const STATUS: Record<string, { label: string; variant: BadgeVariant }> = {
		active: { label: 'Active', variant: 'success' },
		suspended: { label: 'Suspended', variant: 'warning' },
		deleting: { label: 'Deleting', variant: 'danger' },
		purged: { label: 'Purged', variant: 'neutral' }
	};

	let creating = $state(false);
	let filter = $state('');
	const visible = $derived(
		data.orgs.filter((org) => {
			const needle = filter.trim().toLowerCase();
			if (!needle) return true;
			return (
				org.name.toLowerCase().includes(needle) ||
				org.slug.toLowerCase().includes(needle) ||
				org.owners.some((owner) => (owner.email ?? '').toLowerCase().includes(needle))
			);
		})
	);
	const counts = $derived({
		active: data.orgs.filter((org) => org.status === 'active').length,
		inactive: data.orgs.filter((org) => org.status === 'suspended' || org.status === 'deleting')
			.length
	});

	// svelte-ignore state_referenced_locally
	let selfService = $state(data.policy.selfService);
	let savingPolicy = $state(false);
	let suspendReason = $state('');

	function open(orgId: string | null) {
		const url = new URL(page.url.href);
		if (orgId) url.searchParams.set('org', orgId);
		else url.searchParams.delete('org');
		void goto(url, { reset: false });
	}

	function purge(org: { id: string; name: string; slug: string }) {
		askConfirm({
			title: `Purge ${org.name} now?`,
			description:
				'Every project, database, bucket, key and member is deleted for good, without waiting for the grace period. This cannot be undone.',
			confirmLabel: 'Purge now',
			tone: 'danger',
			typeToConfirm: org.slug,
			action: '?/purge',
			fields: { orgId: org.id }
		});
	}

	function finish(org: { id: string; name: string; slug: string }) {
		askConfirm({
			title: `Stop waiting for ${org.name}'s nodes?`,
			description:
				'The rest of the organisation is deleted now. Whatever a node has not confirmed deleting stays on that node, and is listed here so you can remove it by hand.',
			confirmLabel: 'Finish purge',
			tone: 'danger',
			typeToConfirm: org.slug,
			action: '?/finish',
			fields: { orgId: org.id }
		});
	}

	async function suspend(orgId: string) {
		if (!suspendReason.trim()) return toast.error('Give a reason; the org’s members see it.');
		const result = await runAction('?/suspend', { orgId, reason: suspendReason.trim() });
		if (result.type === 'success') suspendReason = '';
	}
</script>

<svelte:head>
	<title>Organisations · Settings · Yoal</title>
</svelte:head>

<SettingsHeader id="organisations">
	{#snippet actions()}
		<Button onclick={() => (creating = true)}><PlusIcon />Create organisation</Button>
	{/snippet}
</SettingsHeader>

<CreateOrgDialog
	bind:open={creating}
	platformAdmin
	oncreated={(org) => {
		toast.success(
			org.invitation
				? `Created ${org.name}; ${org.invitation.email} is invited as owner.`
				: `Created ${org.name}.`
		);
		void goto(page.url.href, { invalidateAll: true });
	}}
/>

<div class="grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
	<Panel
		title="All organisations"
		icon={Building2Icon}
		description="{counts.active} active{counts.inactive
			? `, ${counts.inactive} suspended or deleting`
			: ''}. Purged organisations stay listed because their slugs remain reserved."
		flush
	>
		{#snippet actions()}
			<Input
				bind:value={filter}
				placeholder="Filter by name, slug or owner"
				class="h-8 w-56"
				aria-label="Filter organisations"
			/>
		{/snippet}
		<Table.Root>
			<Table.Header>
				<Table.Row>
					<Table.Head>Organisation</Table.Head>
					<Table.Head>Owners</Table.Head>
					<Table.Head class="text-right">Members</Table.Head>
					<Table.Head class="text-right">Projects</Table.Head>
					<Table.Head class="text-right">Databases</Table.Head>
					<Table.Head>Status</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{#each visible as org (org.id)}
					<Table.Row
						class="cursor-pointer {data.selected?.id === org.id ? 'bg-muted/50' : ''}"
						onclick={() => open(org.id)}
					>
						<Table.Cell>
							<div class="font-medium">{org.name}</div>
							<div class="font-mono text-xs text-muted-foreground">
								{org.slug}{#if org.id === data.currentOrgId}<span class="font-sans">
										· you are here</span
									>{/if}
							</div>
						</Table.Cell>
						<Table.Cell class="max-w-56 truncate text-sm">
							{#if org.owners.length}
								{org.owners.map((owner) => owner.email ?? owner.name ?? owner.userId).join(', ')}
							{:else if org.pendingOwnerEmail}
								<span class="text-muted-foreground">{org.pendingOwnerEmail} (invited)</span>
							{:else}
								<span class="text-muted-foreground">—</span>
							{/if}
						</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{org.members}</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{org.projects}</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{org.databases}</Table.Cell>
						<Table.Cell>
							<Badge variant={STATUS[org.status]?.variant ?? 'neutral'}
								>{STATUS[org.status]?.label ?? org.status}</Badge
							>
						</Table.Cell>
					</Table.Row>
				{:else}
					<Table.Row>
						<Table.Cell colspan={6} class="py-8 text-center text-sm text-muted-foreground"
							>No organisations match.</Table.Cell
						>
					</Table.Row>
				{/each}
			</Table.Body>
		</Table.Root>
	</Panel>

	<div class="space-y-6">
		{#if data.selected}
			{@const org = data.selected}
			<Panel
				title={org.name}
				icon={UsersIcon}
				description="{org.slug} · created {org.createdAt
					? formatDate(org.createdAt)
					: 'before tracking'}{org.createdVia ? ` · ${org.createdVia}` : ''}"
			>
				{#snippet actions()}
					<Button variant="ghost" size="icon-sm" aria-label="Close" onclick={() => open(null)}
						><XIcon /></Button
					>
				{/snippet}
				<div class="space-y-4 text-sm">
					{#if org.status === 'suspended'}
						<p class="rounded-lg bg-warning/10 p-3">
							Suspended: “{org.suspendedReason}”. Members can read but not change anything; sites
							and apps are stopped.
						</p>
					{:else if org.status === 'deleting'}
						<p class="rounded-lg bg-destructive/10 p-3">
							{#if org.purgeReport}
								Purging.{#if org.purgeReport.waitingFor.length}
									Waiting for the nodes to delete {org.purgeReport.waitingFor
										.map(
											(item) =>
												`${item.kind} ${item.name}${item.node ? ` on ${item.node}${item.nodeStatus && item.nodeStatus !== 'online' ? ` (${item.nodeStatus})` : ''}` : ''}`
										)
										.join(', ')}. It finishes on its own {data.abandonDays} days after it started.{/if}
							{:else}
								Scheduled for purge {org.purgeAt ? formatDate(org.purgeAt) : ''}. The owner or you
								can cancel until then.
							{/if}
						</p>
					{:else if org.status === 'purged'}
						<p class="rounded-lg bg-muted p-3">
							Purged {org.purgeAt ? formatDate(org.purgeAt) : ''}. The slug
							<code class="font-mono">{org.slug}</code> stays reserved so no one inherits its registry
							namespace.
						</p>
					{/if}
					{#if org.purgeReport?.abandoned.length}
						<div class="space-y-1 rounded-lg border border-warning/40 p-3 text-xs">
							<p class="font-medium">Left on nodes: delete these data directories by hand</p>
							<ul class="list-disc pl-4">
								{#each org.purgeReport.abandoned as item (`${item.kind}:${item.name}`)}
									<li>
										{item.kind} <code class="font-mono">{item.name}</code> on {item.node ??
											'an unknown node'}
									</li>
								{/each}
							</ul>
						</div>
					{/if}
					{#if org.purgeReport?.errors.length}
						<ul class="space-y-1 text-xs text-destructive">
							{#each org.purgeReport.errors as problem (problem.step)}<li>
									{problem.step}: {problem.message}
								</li>{/each}
						</ul>
					{/if}

					{#if org.memberList.length}
						<ul class="divide-y rounded-lg border">
							{#each org.memberList as member (member.userId)}
								<li class="flex items-center justify-between gap-2 px-3 py-2">
									<span class="min-w-0 truncate"
										>{member.email ?? member.name ?? member.userId}</span
									>
									<span class="text-xs text-muted-foreground capitalize">{member.role}</span>
								</li>
							{/each}
						</ul>
					{/if}

					{#if org.status === 'active' && org.id !== 'platform'}
						<div class="grid gap-2">
							<Input
								bind:value={suspendReason}
								placeholder="Reason, shown to its members"
								maxlength={500}
								aria-label="Suspension reason"
							/>
							<Button variant="outline" onclick={() => suspend(org.id)}
								><ShieldIcon />Suspend</Button
							>
						</div>
					{:else if org.status === 'suspended'}
						<Button variant="outline" onclick={() => runAction('?/unsuspend', { orgId: org.id })}
							>Unsuspend</Button
						>
					{/if}
					{#if org.status === 'deleting'}
						<div class="flex flex-wrap gap-2">
							{#if !org.purgeReport}
								<Button variant="outline" onclick={() => runAction('?/restore', { orgId: org.id })}
									>Cancel deletion</Button
								>
							{/if}
							{#if org.purgeReport}
								<Button variant="destructive" onclick={() => finish(org)}>Finish purge now…</Button>
							{:else}
								<Button variant="destructive" onclick={() => purge(org)}>Purge now…</Button>
							{/if}
						</div>
					{/if}
				</div>
			</Panel>

			{#if org.quotas && data.canSetQuotas}
				<Panel title="Quotas" description="Blank means unlimited.">
					<form
						method="POST"
						action="?/quotas"
						class="grid gap-3"
						use:enhance={() =>
							async ({ result, update }) => {
								await update({ reset: false });
								if (result.type === 'success') toast.success('Quotas saved');
								else if (result.type === 'failure')
									toast.error(
										String((result.data as { message?: unknown })?.message ?? 'Could not save')
									);
							}}
					>
						<input type="hidden" name="orgId" value={org.id} />
						{#each data.quotaFields as field (field.key)}
							{@const current = org.quotas[field.key]}
							<label class="grid grid-cols-[1fr_8rem] items-center gap-2 text-sm">
								<span>{field.label}{field.unit ? ` (${field.unit})` : ''}</span>
								<Input
									name={field.key}
									type="number"
									min="0"
									value={current === -1 ? '' : String(current)}
									placeholder="unlimited"
									class="h-8"
								/>
							</label>
						{/each}
						<Button type="submit" variant="outline" size="sm" class="justify-self-end"
							>Save quotas</Button
						>
					</form>
				</Panel>
			{/if}
		{/if}

		<Panel
			title="Creating organisations"
			description="Platform admins can always create one, for themselves or for someone else."
		>
			<form
				method="POST"
				action="?/policy"
				class="grid gap-4"
				use:enhance={() => {
					savingPolicy = true;
					return async ({ result, update }) => {
						await update({ reset: false });
						savingPolicy = false;
						if (result.type === 'success') toast.success('Organisation policy saved');
						else if (result.type === 'failure')
							toast.error(
								String((result.data as { message?: unknown })?.message ?? 'Could not save')
							);
					};
				}}
			>
				<Field.Field orientation="horizontal" class="gap-2">
					<input type="hidden" name="selfService" value={selfService ? 'on' : ''} />
					<Switch id="org-self-service" bind:checked={selfService} />
					<Field.Content>
						<Field.Label for="org-self-service" class="font-normal"
							>Anyone signed in may create one</Field.Label
						>
						<Field.Description>Off: only you and other platform admins can.</Field.Description>
					</Field.Content>
				</Field.Field>
				<label class="grid grid-cols-[1fr_6rem] items-center gap-2 text-sm">
					<span>Organisations one person may own</span>
					<Input
						name="maxOwnedPerUser"
						type="number"
						min="1"
						max="100"
						value={String(data.policy.maxOwnedPerUser)}
						class="h-8"
					/>
				</label>
				{#if data.canSetQuotas}
					<div class="space-y-2">
						<p class="text-sm font-medium">Quotas a new organisation starts with</p>
						<p class="text-xs text-muted-foreground">
							Blank means no limit. Existing organisations keep theirs.
						</p>
						{#each data.quotaFields as field (field.key)}
							<label class="grid grid-cols-[1fr_8rem] items-center gap-2 text-sm">
								<span>{field.label}{field.unit ? ` (${field.unit})` : ''}</span>
								<Input
									name={field.key}
									type="number"
									min="0"
									value={data.policy.defaultQuotas[field.key] === undefined
										? ''
										: String(data.policy.defaultQuotas[field.key])}
									placeholder="no limit"
									class="h-8"
								/>
							</label>
						{/each}
					</div>
				{/if}
				<Button type="submit" size="sm" class="justify-self-end" disabled={savingPolicy}
					>{savingPolicy ? 'Saving…' : 'Save'}</Button
				>
			</form>
		</Panel>
	</div>
</div>
