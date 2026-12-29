<script lang="ts">
	import { onMount } from 'svelte';
	import { invalidate } from '$app/navigation';
	import type { SchedulingView } from '@yoal/contracts';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import { runAction } from '#lib/actions.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';

	/**
	 * How evenly the work is spread, and the moves that would even it out (docs/CLUSTERING.md §3.10).
	 * Its actions are the Capacity page's.
	 */
	let { scheduling }: { scheduling: SchedulingView } = $props();

	const afterByNode = $derived(
		new Map((scheduling.plan.after ?? []).map((entry) => [entry.nodeId, entry.percent]))
	);
	const pinned = $derived(scheduling.units.filter((unit) => unit.blocker));
	const nodeName = $derived(new Map(scheduling.nodes.map((node) => [node.id, node.name])));
	let busy = $state('');
	let showPinned = $state(false);

	async function act(name: string, action: string, fields: Record<string, string> = {}) {
		busy = name;
		try {
			await runAction(action, fields);
		} finally {
			busy = '';
		}
	}

	const clamp = (value: number) => Math.max(0, Math.min(100, value));

	// Refresh quickly while a workload moves; once a minute otherwise.
	onMount(() => {
		let timer: ReturnType<typeof setTimeout>;
		const tick = () => {
			timer = setTimeout(
				async () => {
					if (document.visibilityState === 'visible') await invalidate('yoal:capacity');
					tick();
				},
				scheduling.units.some((unit) => unit.blocker === 'it is already moving') ? 3_000 : 60_000
			);
		};
		tick();
		return () => clearTimeout(timer);
	});
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Balance</Card.Title>
		<Card.Description>
			Memory reserved by what is placed on each node, against the most it will admit{scheduling.memoryOvercommitPercent >
			100
				? ` (${scheduling.memoryOvercommitPercent}% of its workload budget)`
				: ''}. The thin bar underneath is what the host reports in use right now.
		</Card.Description>
	</Card.Header>
	<Card.Content class="flex flex-col gap-5">
		<div class="flex flex-col gap-4" role="table" aria-label="Memory reserved per node">
			{#each scheduling.nodes as node (node.id)}
				{@const after = afterByNode.get(node.id)}
				{@const moves = after !== undefined && Math.abs(after - node.reservedPercent) >= 0.1}
				<div
					class="grid grid-cols-[minmax(7rem,12rem)_1fr_auto] items-center gap-x-4 gap-y-1"
					role="row"
				>
					<div role="cell">
						<div class="truncate text-sm font-medium">{node.name}</div>
						<div class="text-xs text-muted-foreground">
							{node.zone} · {node.eligible ? node.status : `${node.status}, takes no new work`}
						</div>
					</div>
					<div class="flex flex-col gap-1" role="cell">
						<div
							class="relative h-3 rounded-full bg-muted"
							title="{node.reservedMb} MB reserved of {node.capacityMb} MB"
						>
							<div
								class="h-full rounded-full bg-info"
								style="width: {clamp(node.reservedPercent)}%"
							></div>
							{#if moves}
								<!-- Where the reservation lands after the planned moves. -->
								<div
									class="absolute -top-1 h-5 w-0.5 rounded bg-foreground"
									style="left: calc({clamp(after ?? 0)}% - 1px)"
									title="After rebalancing: {after}%"
								></div>
							{/if}
						</div>
						{#if node.usedMemoryMb !== null && node.totalMemoryMb}
							<div
								class="h-1 rounded-full bg-muted"
								title="{node.usedMemoryMb} MB in use of {node.totalMemoryMb} MB on the host"
							>
								<div
									class="h-full rounded-full bg-muted-foreground/60"
									style="width: {clamp((node.usedMemoryMb / node.totalMemoryMb) * 100)}%"
								></div>
							</div>
						{/if}
					</div>
					<div class="text-right text-sm tabular-nums" role="cell">
						<div>
							{node.reservedPercent}%{#if moves}<span class="text-muted-foreground">
									→ {after}%</span
								>{/if}
						</div>
						<div class="text-xs text-muted-foreground">
							{node.reservedMb} / {node.capacityMb} MB · {node.copies} cop{node.copies === 1
								? 'y'
								: 'ies'}{node.cpuPercent !== null ? ` · CPU ${node.cpuPercent}%` : ''}
						</div>
					</div>
				</div>
			{/each}
		</div>

		<div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
			<span class="flex items-center gap-1.5"
				><span class="h-2 w-4 rounded-full bg-info"></span> Reserved</span
			>
			<span class="flex items-center gap-1.5"
				><span class="h-1 w-4 rounded-full bg-muted-foreground/60"></span> In use on the host</span
			>
			{#if scheduling.plan.moves.length > 0}
				<span class="flex items-center gap-1.5"
					><span class="h-3 w-0.5 rounded bg-foreground"></span> After rebalancing</span
				>
			{/if}
		</div>

		<div class="rounded-lg border p-4">
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0">
					<div class="text-sm font-medium">Rebalance</div>
					<p class="text-sm text-muted-foreground">{scheduling.plan.summary}</p>
				</div>
				<div class="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={busy !== ''}
						onclick={() =>
							act('strategy', '?/strategy', {
								strategy: scheduling.strategy === 'spread' ? 'pack' : 'spread',
								autoRebalance: String(scheduling.autoRebalance)
							})}
					>
						Switch to {scheduling.strategy === 'spread' ? 'pack' : 'spread'}
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={busy !== ''}
						onclick={() =>
							act('strategy', '?/strategy', {
								strategy: scheduling.strategy,
								autoRebalance: String(!scheduling.autoRebalance)
							})}
					>
						Turn automatic rebalance {scheduling.autoRebalance ? 'off' : 'on'}
					</Button>
					<Button
						size="sm"
						disabled={busy !== '' || scheduling.plan.moves.length === 0}
						onclick={() => act('rebalance', '?/rebalance', { strategy: scheduling.strategy })}
					>
						{busy === 'rebalance'
							? 'Moving…'
							: `Make ${scheduling.plan.moves.length || 'no'} move${scheduling.plan.moves.length === 1 ? '' : 's'}`}
					</Button>
				</div>
			</div>
			{#if scheduling.plan.moves.length > 0}
				<ul class="mt-3 flex flex-col gap-1.5 text-sm">
					{#each scheduling.plan.moves as move (move.unitId)}
						<li class="flex flex-wrap items-center gap-2">
							<span class="font-medium">{move.label}</span>
							<span class="text-muted-foreground">{move.memoryMb} MB</span>
							<span class="font-mono text-xs">{move.fromNodeName}</span>
							<ArrowRightIcon class="size-3.5 text-muted-foreground" />
							<span class="font-mono text-xs">{move.toNodeName}</span>
						</li>
					{/each}
				</ul>
			{/if}
			<p class="mt-3 text-xs text-muted-foreground">
				<span class="font-medium text-foreground"
					>{scheduling.strategy === 'spread' ? 'Spread' : 'Pack'}</span
				>
				{scheduling.strategy === 'spread'
					? 'keeps headroom on every node. Pack fills nodes one at a time, so a node can be freed.'
					: 'fills nodes one at a time, so a node can be freed. Spread keeps headroom on every node.'}
				An app with nothing attached moves without downtime: the old copy serves until the new one is
				up.
			</p>
		</div>

		{#if pinned.length > 0}
			<div>
				<button
					class="text-sm text-muted-foreground underline-offset-4 hover:underline"
					onclick={() => (showPinned = !showPinned)}
				>
					{showPinned ? 'Hide' : 'Show'} the {pinned.length} workload{pinned.length === 1
						? ''
						: 's'} that cannot move
				</button>
				{#if showPinned}
					<table class="mt-2 w-full text-sm">
						<thead class="text-left text-xs tracking-wide text-muted-foreground uppercase">
							<tr class="border-b"
								><th class="px-2 py-2">Workload</th><th class="px-2 py-2">Node</th><th
									class="px-2 py-2">Why it stays</th
								></tr
							>
						</thead>
						<tbody>
							{#each pinned as unit (unit.id)}
								<tr class="border-b last:border-0">
									<td class="px-2 py-2 font-medium">{unit.label}</td>
									<td class="px-2 py-2 font-mono text-xs"
										>{nodeName.get(unit.nodeId) ?? unit.nodeId}</td
									>
									<td class="px-2 py-2 text-muted-foreground">{unit.blocker}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				{/if}
			</div>
		{/if}
	</Card.Content>
</Card.Root>
