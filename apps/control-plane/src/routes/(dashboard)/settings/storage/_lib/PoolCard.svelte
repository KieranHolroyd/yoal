<script lang="ts">
	import { applyAction, enhance } from '$app/forms';
	import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
	import CircleArrowUpIcon from '@lucide/svelte/icons/circle-arrow-up';
	import ScaleIcon from '@lucide/svelte/icons/scale';
	import TerminalIcon from '@lucide/svelte/icons/terminal';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import CombineIcon from '@lucide/svelte/icons/combine';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import type { PoolView } from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import SecretDialog from '#lib/components/yoal/SecretDialog.svelte';
	import { formatRelative } from '../../../_lib/format.js';
	import PoolBenches from './PoolBenches.svelte';
	import PoolMember from './PoolMember.svelte';
	import { poolHealth, poolHealthBadge, poolMemberAnchor, stateBadge, tierTone } from './pools.js';

	/** One disk pool: state, version, members and speed tests. */
	let {
		pool,
		holds,
		nodeName,
		onedit
	}: {
		pool: PoolView;
		/** What is stored on the mounted pool (from the disk it is registered as). */
		holds: string[];
		nodeName: (id: string) => string;
		onedit: (pool: PoolView) => void;
	} = $props();

	const primary = $derived(pool.members.find((member) => member.role === 'primary') ?? null);
	const clustered = $derived(pool.members.length > 1);
	const removing = $derived(pool.state === 'removing');
	/** One health line from the members' reports (D478); each reason links to its member. */
	const health = $derived(poolHealth(pool.members, nodeName));
	/** The node the pool's disk row is on: the primary, or after a failover the lease holder. */
	const diskNode = $derived(pool.diskNodeId ? nodeName(pool.diskNodeId) : (primary?.nodeName ?? 'its primary'));

	// The external witness's install script carries the pool token: fetched on demand, dropped on close.
	let script = $state<string | null>(null);
	let scriptOpen = $state(false);
	$effect(() => {
		if (!scriptOpen) script = null;
	});

	function follow() {
		const failover = pool.failover;
		if (!failover) return;
		askConfirm({
			title: `Move what is stored on “${pool.name}” to ${failover.toNodeName}?`,
			description: `${failover.toNodeName} holds the pool’s lease, so the writable copy is there. Databases, object storage, queues and app volumes on the pool, and the apps that use them, restart on ${failover.toNodeName}. Nothing is copied: the pool already holds the files there.`,
			confirmLabel: 'Move apps',
			action: '?/followPool',
			fields: { id: pool.id }
		});
	}

	function upgrade() {
		if (!pool.upgradeTo) return;
		askConfirm({
			title: `Update “${pool.name}” to yoal-pool ${pool.upgradeTo}?`,
			description:
				'Each node downloads the new yoal-pool and restarts its daemon. Files in the pool are unavailable for a few seconds on each node while it restarts, and services using it may see errors in that time.',
			confirmLabel: 'Update pool',
			action: '?/upgradePool',
			fields: { id: pool.id }
		});
	}

	function remove() {
		askConfirm({
			title: `Delete the pool “${pool.name}”?`,
			description: `Each node stops its daemon and unmounts ${pool.mountPath}. Nothing is deleted: the files stay on each disk under yoal/pool/${pool.id}/ as plain files, and the disks become ordinary disks again.`,
			confirmLabel: 'Delete pool',
			tone: 'danger',
			action: '?/deletePool',
			fields: { id: pool.id },
			typeToConfirm: pool.name
		});
	}
</script>

<section class="space-y-3 rounded-lg border p-3">
	<div class="flex flex-wrap items-center gap-2">
		<CombineIcon class="size-4 text-muted-foreground" />
		<h3 class="text-sm font-semibold">{pool.name}</h3>
		<Badge variant={stateBadge[pool.state].tone}>{stateBadge[pool.state].label}</Badge>
		<Badge variant={tierTone[pool.tier]} title="The tier the pool counts as when services are stored on it"
			>{pool.tier}</Badge
		>
		<span class="font-mono text-xs text-muted-foreground">{pool.mountPath}</span>
		<div class="ml-auto flex gap-1">
			<Button
				variant="ghost"
				size="xs"
				disabled={removing}
				onclick={() => onedit(pool)}
				aria-label="Edit {pool.name}"
			>
				<PencilIcon class="size-3.5" />Edit
			</Button>
			<Button
				variant="ghost"
				size="xs"
				aria-label="Delete {pool.name}"
				title={holds.length
					? `Holds ${holds.join(', ')}. Move or delete them first.`
					: 'Delete this pool'}
				disabled={removing || holds.length > 0}
				onclick={remove}
			>
				<Trash2Icon class="size-3.5" />
			</Button>
		</div>
	</div>

	{#if !removing && pool.state !== 'pending'}
		<div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs" aria-label="Pool health">
			<Badge variant={poolHealthBadge[health.state].tone}>{poolHealthBadge[health.state].label}</Badge>
			{#if health.reasons.length === 0}
				<span class="text-muted-foreground">Every member is running and reporting.</span>
			{:else}
				<ul class="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
					{#each health.reasons as reason, index (`${reason.nodeId}:${reason.state}:${index}`)}
						<li>
							<a class="font-medium text-foreground underline-offset-2 hover:underline" href="#{poolMemberAnchor(pool.id, reason.nodeId)}"
								>{reason.nodeName}</a
							>
							{reason.text}
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}

	{#if pool.failover}
		<div class="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
			<TriangleAlertIcon class="size-3.5 shrink-0 text-warning" />
			<span>
				{pool.failover.toNodeName} took over the pool’s lease from {pool.failover.fromNodeName}. What is stored on
				it still runs on {pool.failover.fromNodeName}, which sees the pool read-only.
				{#if pool.failover.automatic}The failover controller moves it within a minute.{/if}
			</span>
			{#if !pool.failover.automatic}
				<Button size="xs" class="ml-auto" onclick={follow}>
					<ArrowRightLeftIcon class="size-3.5" />Move apps to {pool.failover.toNodeName}
				</Button>
			{/if}
		</div>
	{/if}

	{#if pool.message}
		<p
			class="text-xs {pool.state === 'failed'
				? 'text-destructive'
				: pool.state === 'degraded'
					? 'text-warning'
					: 'text-muted-foreground'}"
		>
			{pool.message}
		</p>
	{/if}

	<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
		<span>yoal-pool {pool.version}</span>
		{#if pool.upgradeTo}
			<Button variant="outline" size="xs" disabled={removing} onclick={upgrade}>
				<CircleArrowUpIcon class="size-3.5" />Update to {pool.upgradeTo}
			</Button>
		{/if}
		<span>
			{#if pool.diskId}
				A storage target on {diskNode}: {holds.length
					? `holds ${holds.join(', ')}.`
					: 'nothing stored on it yet.'}
			{:else}
				Becomes a storage target on {primary?.nodeName ?? 'its primary'} once it is mounted.
			{/if}
		</span>
		<span>
			Keeps {pool.minFreeGb} GB free per disk.
			{pool.tiering.enabled
				? `Moves files off fast disks above ${Math.round(pool.tiering.fastHighWatermark * 100)}% full.`
				: 'Tiering is off: files stay where they were written.'}
		</span>
	</div>

	<div class="space-y-2">
		{#each pool.members as member (member.nodeId)}
			<PoolMember {member} {nodeName} {clustered} anchor={poolMemberAnchor(pool.id, member.nodeId)} />
		{/each}
		{#if pool.externalWitness}
			{@const witness = pool.externalWitness}
			<div class="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2.5 text-sm">
				<ScaleIcon class="size-3.5 text-muted-foreground" />
				<span class="font-medium">{witness.name}</span>
				<Badge variant="outline">external witness</Badge>
				<span class="font-mono text-xs text-muted-foreground">{witness.address}</span>
				<span class="text-xs {witness.lastOkAt ? 'text-muted-foreground' : 'text-warning'}">
					{witness.lastOkAt ? `Answered the primary ${formatRelative(witness.lastOkAt)}` : 'Not heard from yet'}{witness.error
						? ` — ${witness.error}`
						: ''}
				</span>
				<form
					method="POST"
					action="?/witnessSetup"
					class="ml-auto"
					use:enhance={() =>
						async ({ result }) => {
							if (result.type === 'success' && typeof result.data?.script === 'string') {
								script = result.data.script;
								scriptOpen = true;
							} else await applyAction(result);
						}}
				>
					<input type="hidden" name="id" value={pool.id} />
					<Button type="submit" variant="outline" size="xs" disabled={removing}>
						<TerminalIcon class="size-3.5" />Install script
					</Button>
				</form>
				<p class="w-full text-xs text-muted-foreground">
					Stores no files and runs outside Yoal (a Raspberry Pi is enough). It votes on which member holds the
					lease, so losing one of two members does not stop writes.
				</p>
			</div>
		{/if}
	</div>

	<PoolBenches {pool} {nodeName} />
</section>

{#if script}
	<SecretDialog
		bind:open={scriptOpen}
		title="Install the witness for {pool.name}"
		description="Run this as root on the witness machine ({pool.externalWitness?.host}). It installs the static yoal-pool, writes the pool token to a root-only file and starts the witness under systemd. Every member must reach {pool.externalWitness?.address}."
		value={script}
		multiline
	/>
{/if}
