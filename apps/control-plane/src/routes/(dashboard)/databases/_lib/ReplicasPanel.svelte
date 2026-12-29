<script lang="ts">
	import ArrowLeftRightIcon from '@lucide/svelte/icons/arrow-left-right';
	import ArrowUpCircleIcon from '@lucide/svelte/icons/circle-arrow-up';
	import BookOpenIcon from '@lucide/svelte/icons/book-open';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import type {
		DatabaseFailoverView,
		DatabaseReplicaView,
		DatabaseView,
		NodeCapacityView,
		StorageChoices
	} from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import { formatBytes, formatDateTime, formatRelative } from '../../_lib/format.js';

	/**
	 * Postgres streaming read replicas (docs/DATABASES.md §18, D256): the database's Replicas tab.
	 * Status and lag come from the primary's slot sample. Without a named node Yoal places the
	 * replica itself. Switchover is the planned, lossless hand-over; promotion is the failover that
	 * may lose commits. Both are typed confirmations and never offered over MCP.
	 */
	let {
		db,
		replicas,
		failovers,
		targets,
		storageChoices,
		switchoverEnabled,
		maxReplicas,
		envPrefixes,
		defaultEnvPrefix,
		canUpdate
	}: {
		db: DatabaseView;
		replicas: DatabaseReplicaView[];
		failovers: DatabaseFailoverView[];
		/** Online nodes a replica could be added on (the primary's own node included). */
		targets: NodeCapacityView[];
		storageChoices: StorageChoices | null;
		switchoverEnabled: boolean;
		maxReplicas: number;
		/** Env prefixes of the attached apps; the read variables use the same ones. */
		envPrefixes: string[];
		defaultEnvPrefix: string;
		canUpdate: boolean;
	} = $props();

	const PROMOTION_MAX_LAG_BYTES = 64 * 1024 * 1024;
	const PROMOTION_MAX_LAG_SECONDS = 60;
	const REPORT_STALE_MS = 120_000;

	const deleted = $derived(db.deletedAt !== null);
	const failingOver = $derived(
		failovers.some((item) => item.stage !== 'completed' && item.stage !== 'failed')
	);
	const live = $derived(replicas.filter((replica) => !replica.removing));
	const used = $derived(new Set(replicas.map((replica) => replica.nodeId)));
	const addable = $derived(targets.filter((node) => !used.has(node.nodeId)));
	const atLimit = $derived(live.length >= maxReplicas);
	const crossNode = $derived(live.some((replica) => !replica.sameNode));
	const prefixes = $derived(envPrefixes.length ? [...new Set(envPrefixes)] : [defaultEnvPrefix]);
	const storageOffered = $derived(
		storageChoices?.targets.some((target) => target.value !== 'system' && target.available) ?? false
	);

	let node = $state('');
	let spread = $state<'node' | 'zone'>('node');

	function lag(replica: DatabaseReplicaView): string | null {
		if (replica.lagSeconds === null && replica.lagBytes === null) return null;
		const parts: string[] = [];
		if (replica.lagSeconds !== null)
			parts.push(
				`${replica.lagSeconds < 10 ? replica.lagSeconds.toFixed(1) : Math.round(replica.lagSeconds)} s`
			);
		if (replica.lagBytes !== null) parts.push(formatBytes(replica.lagBytes));
		return parts.join(' · ');
	}

	/** Mirrors the server's §9.3 checks, so the dialog says up front that data may be lost. */
	function risks(replica: DatabaseReplicaView): string[] {
		const out: string[] = [];
		if (replica.status !== 'streaming') out.push(`it is ${replica.status}`);
		if (replica.lagBytes !== null && replica.lagBytes > PROMOTION_MAX_LAG_BYTES)
			out.push(`${formatBytes(replica.lagBytes)} behind`);
		if (replica.lagSeconds !== null && replica.lagSeconds > PROMOTION_MAX_LAG_SECONDS)
			out.push(`${Math.round(replica.lagSeconds)} s behind`);
		if (!replica.reportedAt || Date.now() - Date.parse(replica.reportedAt) > REPORT_STALE_MS)
			out.push('its lag was not reported recently');
		return out;
	}

	function promotable(replica: DatabaseReplicaView): boolean {
		return (
			canUpdate &&
			!deleted &&
			!failingOver &&
			!replica.sameNode &&
			!replica.removing &&
			replica.replayLsn !== null &&
			replica.status !== 'pending' &&
			replica.status !== 'failed' &&
			replica.status !== 'lost'
		);
	}

	/** A switchover needs a replica that serves reads and follows the current primary. */
	function switchable(replica: DatabaseReplicaView): boolean {
		return (
			switchoverEnabled &&
			promotable(replica) &&
			(replica.status === 'streaming' || replica.status === 'lagging') &&
			replica.primaryGeneration === db.primaryGeneration
		);
	}

	function switchover(replica: DatabaseReplicaView) {
		askConfirm({
			title: `Switch over to the replica on ${replica.nodeName ?? replica.nodeId}?`,
			description:
				`Planned hand-over with no lost commits: the primary on ${db.nodeName ?? db.nodeId} stops taking writes for a moment, ` +
				'the replica replays the last commit, then it becomes the primary and attached apps are re-pointed. ' +
				'If the replica cannot catch up within the budget, nothing changes and writes resume.',
			confirmLabel: 'Switch over',
			typeToConfirm: db.name,
			action: '?/switchoverReplica',
			fields: { id: replica.id, generation: String(db.primaryGeneration) }
		});
	}

	function promote(replica: DatabaseReplicaView) {
		const risky = risks(replica);
		askConfirm({
			title: `Promote the replica on ${replica.nodeName ?? replica.nodeId}?`,
			description:
				`Failover: the current primary on ${db.nodeName ?? db.nodeId} is stopped first, then this replica becomes the primary ` +
				'and attached apps are re-pointed (their connections drop once). The old primary cannot be brought back in place; ' +
				'its node deletes its copy when it next checks in.' +
				(switchoverEnabled
					? ' While the primary is healthy, prefer a switchover: it loses nothing.'
					: '') +
				(risky.length
					? ` Commits it has not replayed are lost: ${risky.join('; ')}.`
					: ' It is streaming within the 64 MB / 60 s budget.'),
			confirmLabel: risky.length ? 'Promote and accept data loss' : 'Promote',
			tone: 'danger',
			typeToConfirm: db.name,
			action: '?/promoteReplica',
			fields: {
				id: replica.id,
				generation: String(db.primaryGeneration),
				...(risky.length ? { acceptDataLoss: 'on' } : {})
			}
		});
	}

	function remove(replica: DatabaseReplicaView) {
		askConfirm({
			title: `Remove the replica on ${replica.nodeName ?? replica.nodeId}?`,
			description:
				'It stops, its node deletes its copy of the data and the primary drops its replication slot. The primary is untouched; ' +
				'apps reading from it lose their read URL.',
			confirmLabel: 'Remove replica',
			tone: 'danger',
			action: '?/removeReplica',
			fields: { id: replica.id }
		});
	}
</script>

<Panel
	title="Read replicas"
	icon={LayersIcon}
	description="Streaming copies of the primary that serve reads and can take over. Reads can trail the primary by the lag."
>
	{#snippet actions()}
		<Badge variant="outline" class="font-mono text-[10px]">{live.length} / {maxReplicas}</Badge>
	{/snippet}

	{#if replicas.length === 0}
		<p class="text-sm text-muted-foreground">
			No replicas yet. One on another node keeps a hot copy that can take over if this node is lost
			and gives attached apps a read URL; one on the same node only adds read capacity.
		</p>
	{:else}
		<div class="space-y-2">
			{#each replicas as replica (replica.id)}
				<div
					class="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
				>
					<div class="min-w-0 space-y-1">
						<div class="flex flex-wrap items-center gap-2">
							<span class="font-medium">{replica.nodeName ?? replica.nodeId}</span>
							{#if replica.sameNode}
								<Badge variant="outline" class="text-[10px]">same node · reads only</Badge>
							{:else}
								<Badge variant="outline" class="font-mono text-[10px]"
									>{replica.zone ?? 'zone?'}</Badge
								>
							{/if}
							{#if replica.mode === 'sync' || db.durability.syncReplicaNodeId === replica.nodeId}
								<Badge variant="info" class="text-[10px]">sync</Badge>
							{/if}
							<StatusBadge status={replica.removing ? 'removing' : replica.status} />
							{#if lag(replica)}
								<span class="text-xs text-muted-foreground">lag {lag(replica)}</span>
							{/if}
						</div>
						<div class="text-xs text-muted-foreground">
							<span class="font-mono">{replica.id}</span>
							{#if replica.hostPort !== null}· port {replica.hostPort}{/if}
							{#if replica.replayLsn}· replayed <span class="font-mono">{replica.replayLsn}</span
								>{/if}
							{#if replica.reportedAt}· reported {formatRelative(replica.reportedAt)}{/if}
							· added {formatRelative(replica.createdAt)}
						</div>
						{#if replica.status === 'pending' && !replica.removing}
							<p class="text-xs text-muted-foreground">
								Copying the primary with pg_basebackup; it starts streaming when the copy is done.
							</p>
						{/if}
						{#if replica.message}
							<p class="text-xs text-muted-foreground">{replica.message}</p>
						{/if}
					</div>
					{#if canUpdate && !replica.removing}
						<div class="flex items-center gap-1">
							{#if switchable(replica)}
								<Button variant="outline" size="xs" onclick={() => switchover(replica)}>
									<ArrowLeftRightIcon class="size-3.5" />Switch over
								</Button>
							{/if}
							{#if promotable(replica)}
								<Button variant="outline" size="xs" onclick={() => promote(replica)}>
									<ArrowUpCircleIcon class="size-3.5" />Promote
								</Button>
							{/if}
							<Button
								variant="ghost"
								size="xs"
								aria-label="Remove replica"
								onclick={() => remove(replica)}
							>
								<TrashIcon class="size-3.5" />
							</Button>
						</div>
					{/if}
				</div>
			{/each}
		</div>
		{#if !crossNode}
			<p class="mt-2 text-xs text-muted-foreground">
				Every replica shares the primary's node, so none can take over if that node is lost.
			</p>
		{/if}
	{/if}

	{#if canUpdate && !deleted}
		{#if atLimit}
			<p class="mt-3 text-xs text-muted-foreground">
				At this install's limit of {maxReplicas} replica{maxReplicas === 1 ? '' : 's'} per database (System
				→ Server networking, <span class="font-mono">database.maxReplicas</span>).
			</p>
		{:else}
			<form method="POST" action="?/addReplica" class="mt-3 flex flex-wrap items-end gap-2">
				<div class="space-y-1">
					<label class="block text-xs text-muted-foreground" for="replica-node">Node</label>
					<NativeSelect.Root id="replica-node" name="node" class="h-8" bind:value={node}>
						<NativeSelect.Option value="">Automatic</NativeSelect.Option>
						{#each addable as target (target.nodeId)}
							<NativeSelect.Option value={target.nodeId}>
								{target.name}{target.nodeId === db.nodeId
									? ' (same node: reads only)'
									: ` (${target.freeMemoryMb} MB free)`}
							</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</div>
				{#if node === ''}
					<div class="space-y-1">
						<label class="block text-xs text-muted-foreground" for="replica-spread">Spread</label>
						<NativeSelect.Root id="replica-spread" name="spread" class="h-8" bind:value={spread}>
							<NativeSelect.Option value="node">Another node</NativeSelect.Option>
							<NativeSelect.Option value="zone">Another zone</NativeSelect.Option>
						</NativeSelect.Root>
					</div>
				{/if}
				{#if storageChoices && storageOffered}
					<div class="space-y-1">
						<label class="block text-xs text-muted-foreground" for="replica-storage">Storage</label>
						<NativeSelect.Root id="replica-storage" name="storage" class="h-8" value="">
							<NativeSelect.Option value="">Same kind as the primary</NativeSelect.Option>
							{#each storageChoices.targets as target (target.value)}
								<NativeSelect.Option value={target.value} disabled={!target.available}>
									{target.label}{target.available ? '' : ' · none yet'}
								</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					</div>
				{/if}
				<Button type="submit" size="sm" variant="outline"><PlusIcon />Add replica</Button>
			</form>
			<p class="mt-1 text-xs text-muted-foreground">
				Automatic picks an online data node that holds no copy of this database yet, with room for
				{db.memoryMb} MB. Each replica reserves the database's memory on its node.
			</p>
		{/if}
	{/if}
</Panel>

<Panel
	title="Reading from replicas"
	icon={BookOpenIcon}
	description="Attached apps get these while a replica they can reach is serving reads; they restart once when the read target changes."
>
	<div class="flex flex-wrap gap-1.5">
		{#each prefixes as prefix (prefix)}
			{#each ['READ_URL', 'READ_URLS', 'READ_HOST', 'READ_PORT'] as suffix (suffix)}
				<code class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{prefix}_{suffix}</code>
			{/each}
		{/each}
	</div>
	<p class="mt-2 text-xs text-muted-foreground">
		Same credentials as <span class="font-mono">{prefixes[0]}_URL</span>. Send read-only queries
		that tolerate the lag to the read URL; keep writes and read-your-writes on the primary URL.
		<span class="font-mono">_READ_URLS</span> lists every readable replica, comma-separated.
	</p>
</Panel>

{#if failovers.length > 0}
	<Panel
		title="Promotions and switchovers"
		icon={ArrowUpCircleIcon}
		description="Every hand-over of the primary, newest first · primary generation {db.primaryGeneration}"
	>
		<div class="space-y-1">
			{#each failovers.slice(0, 10) as failover (failover.id)}
				<p class="text-xs">
					<span class="text-muted-foreground">{formatDateTime(failover.startedAt)}</span>
					{failover.fromNodeName ?? failover.fromNodeId ?? '?'} → {failover.toNodeName ??
						failover.toNodeId}
					<StatusBadge status={failover.stage} />
					{#if failover.message}<span class="text-muted-foreground">{failover.message}</span>{/if}
				</p>
			{/each}
		</div>
	</Panel>
{/if}
