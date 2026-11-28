<script lang="ts">
	import GaugeIcon from '@lucide/svelte/icons/gauge';
	import NetworkIcon from '@lucide/svelte/icons/network';
	import type { PoolBenchView, PoolView } from '@yoal/contracts';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { formatRelative } from '../../../_lib/format.js';
	import { benchActive, gbps, iops, mbps, ms } from './pools.js';

	/** Speed tests for one pool (docs/POOLFS.md §6, D264): through the mount, and node to node. */
	let { pool, nodeName }: { pool: PoolView; nodeName: (id: string) => string } = $props();

	const primary = $derived(pool.members.find((member) => member.role === 'primary') ?? null);
	const running = $derived(pool.benches.some(benchActive));
	const recent = $derived(pool.benches.slice(0, 4));

	// Network test endpoints: primary → first replica by default.
	let fromNodeId = $state('');
	let toNodeId = $state('');
	$effect(() => {
		const ids = pool.members.map((member) => member.nodeId);
		if (!ids.includes(fromNodeId)) fromNodeId = primary?.nodeId ?? ids[0] ?? '';
		if (!ids.includes(toNodeId) || toNodeId === fromNodeId)
			toNodeId =
				pool.members.find((member) => member.role === 'replica' && member.nodeId !== fromNodeId)
					?.nodeId ??
				ids.find((id) => id !== fromNodeId) ??
				'';
	});
	let starting = $state(false);

	function testDisk() {
		askConfirm({
			title: `Test the speed of “${pool.name}”?`,
			description: `${primary?.nodeName ?? 'The primary'} writes a 512 MiB scratch file through ${pool.mountPath}, reads it back, then measures random reads and flush latency. It loads the pool’s disks for under a minute and deletes the file afterwards.`,
			confirmLabel: 'Start test',
			action: '?/benchPool',
			fields: { id: pool.id, kind: 'disk' }
		});
	}

	async function testNet() {
		if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) return;
		starting = true;
		try {
			await runAction('?/benchPool', { id: pool.id, kind: 'net', fromNodeId, toNodeId });
		} finally {
			starting = false;
		}
	}

	const statusTone: Record<PoolBenchView['status'], 'info' | 'success' | 'danger'> = {
		queued: 'info',
		running: 'info',
		succeeded: 'success',
		failed: 'danger'
	};
	const statusLabel: Record<PoolBenchView['status'], string> = {
		queued: 'Waiting for the node…',
		running: 'Running…',
		succeeded: 'Done',
		failed: 'Failed'
	};
</script>

<div class="space-y-2">
	<div class="flex flex-wrap items-center gap-2">
		<span class="text-xs font-medium text-muted-foreground">Speed tests</span>
		<div class="ml-auto flex flex-wrap items-center gap-2">
			<Button
				variant="outline"
				size="xs"
				disabled={running || !primary || pool.state === 'pending'}
				title={pool.state === 'pending' ? 'Wait until the pool is mounted' : undefined}
				onclick={testDisk}
			>
				<GaugeIcon class="size-3.5" />Test pool speed
			</Button>
			{#if pool.members.length >= 2}
				<div class="flex flex-wrap items-center gap-1.5">
					<NativeSelect.Root
						size="sm"
						bind:value={fromNodeId}
						aria-label="Network test from"
						disabled={running || starting}
					>
						{#each pool.members as member (member.nodeId)}
							<NativeSelect.Option value={member.nodeId}>{member.nodeName}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
					<span class="text-xs text-muted-foreground" aria-hidden="true">→</span>
					<NativeSelect.Root
						size="sm"
						bind:value={toNodeId}
						aria-label="Network test to"
						disabled={running || starting}
					>
						{#each pool.members as member (member.nodeId)}
							<NativeSelect.Option value={member.nodeId} disabled={member.nodeId === fromNodeId}
								>{member.nodeName}</NativeSelect.Option
							>
						{/each}
					</NativeSelect.Root>
					<Button
						variant="outline"
						size="xs"
						disabled={running || starting || !fromNodeId || !toNodeId || fromNodeId === toNodeId}
						onclick={testNet}
					>
						{#if starting}<Spinner class="size-3" />{:else}<NetworkIcon class="size-3.5" />{/if}Test
						network
					</Button>
				</div>
			{/if}
		</div>
	</div>

	{#if recent.length === 0}
		<p class="text-xs text-muted-foreground">
			No tests yet. The disk test measures the pool itself, through its mount, including the
			filesystem’s own overhead.{pool.members.length >= 2
				? ' The network test measures the path the pool replicates over.'
				: ''}
		</p>
	{:else}
		<ul class="divide-y rounded-md border">
			{#each recent as bench (bench.id)}
				{@const result = bench.result}
				<li class="space-y-1.5 px-3 py-2 text-xs">
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-medium">
							{bench.kind === 'disk'
								? `Disk on ${nodeName(bench.fromNodeId)}`
								: `Network ${nodeName(bench.fromNodeId)} → ${bench.toNodeId ? nodeName(bench.toNodeId) : '?'}`}
						</span>
						<Badge variant={statusTone[bench.status]}>
							{#if benchActive(bench)}<Spinner class="size-3" />{/if}{statusLabel[bench.status]}
						</Badge>
						<span class="ml-auto text-muted-foreground"
							>{formatRelative(bench.finishedAt ?? bench.createdAt)}</span
						>
					</div>
					{#if result && bench.status === 'succeeded'}
						{#if bench.kind === 'disk'}
							<dl class="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-5">
								<div>
									<dt class="text-muted-foreground">Seq write</dt>
									<dd class="font-mono tabular-nums">{mbps(result.seqWriteMBps)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Seq read</dt>
									<dd class="font-mono tabular-nums">{mbps(result.seqReadMBps)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">4K read IOPS</dt>
									<dd class="font-mono tabular-nums">{iops(result.randReadIops)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Flush p50</dt>
									<dd class="font-mono tabular-nums">{ms(result.flushP50Ms)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Flush p99</dt>
									<dd class="font-mono tabular-nums">{ms(result.flushP99Ms)}</dd>
								</div>
							</dl>
							{#if result.direct === false}
								<p class="text-[11px] text-muted-foreground">
									The pool refused direct I/O, so these numbers include the page cache and read
									higher than the disks really are.
								</p>
							{/if}
						{:else}
							<dl class="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-4">
								<div>
									<dt class="text-muted-foreground">Round trip p50</dt>
									<dd class="font-mono tabular-nums">{ms(result.rttP50Ms)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Round trip p99</dt>
									<dd class="font-mono tabular-nums">{ms(result.rttP99Ms)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Upload</dt>
									<dd class="font-mono tabular-nums">{gbps(result.uploadGbps)}</dd>
								</div>
								<div>
									<dt class="text-muted-foreground">Download</dt>
									<dd class="font-mono tabular-nums">{gbps(result.downloadGbps)}</dd>
								</div>
							</dl>
						{/if}
					{/if}
					{#if bench.status === 'failed'}
						<p class="break-words text-destructive">
							{bench.error ?? result?.error ?? 'The test failed.'}
						</p>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</div>
