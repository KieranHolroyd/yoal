<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import CombineIcon from '@lucide/svelte/icons/combine';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { POOL_MOUNT_ROOT, type DiskView, type PoolOverview, type PoolView } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import Panel from '../../../_lib/Panel.svelte';
	import PoolCard from './PoolCard.svelte';
	import PoolDialog from './PoolDialog.svelte';
	import { poolsBusy } from './pools.js';

	/**
	 * Settings → Storage → Disk pools (docs/POOLFS.md §7, D268). Only rendered while the
	 * `DISK_POOLS` flag is on; the page passes `null` otherwise and shows nothing.
	 */
	let { overview, disks }: { overview: PoolOverview; disks: DiskView[] } = $props();

	const names = $derived(new Map(overview.candidates.map((candidate) => [candidate.nodeId, candidate.nodeName])));
	const nodeName = (id: string) => names.get(id) ?? id;

	/** What is stored on each mounted pool, from the disk it is registered as (minus the pool itself). */
	function holdsOf(pool: PoolView): string[] {
		if (!pool.diskId) return [];
		const disk = disks.find((item) => item.id === pool.diskId);
		return (disk?.holds ?? []).filter((hold) => hold !== `the disk pool ${pool.name}`);
	}

	// While a pool starts or a speed test runs, refresh so the result appears.
	const busy = $derived(poolsBusy(overview.pools));
	$effect(() => {
		if (!busy) return;
		const timer = setInterval(() => void invalidateAll(), 4_000);
		return () => clearInterval(timer);
	});

	// The dialog is re-created each time it opens (see PoolDialog), keyed by this counter.
	let dialogOpen = $state(false);
	let dialogPool = $state<PoolView | null>(null);
	let dialogKey = $state(0);

	function openCreate() {
		dialogPool = null;
		dialogKey += 1;
		dialogOpen = true;
	}

	function openEdit(pool: PoolView) {
		dialogPool = pool;
		dialogKey += 1;
		dialogOpen = true;
	}
</script>

<Panel
	title="Disk pools"
	icon={CombineIcon}
	count={overview.pools.length}
	description={`A pool joins disks into one filesystem at ${POOL_MOUNT_ROOT}/<name>. It keeps hot files on fast disks, can mirror to other nodes, and appears as a disk you can store services on.`}
	class="mb-5"
>
	{#snippet actions()}
		<Button variant="outline" size="sm" onclick={openCreate}><PlusIcon />Add pool</Button>
	{/snippet}
	{#if overview.pools.length === 0}
		<p class="text-sm text-muted-foreground">
			No pools yet. Add the disks you want to pool under Disks below first, then press Add pool.
			Every file stays whole, as a plain file on one of the disks, so a disk taken out still reads
			on its own.
		</p>
	{:else}
		<div class="space-y-4">
			{#each overview.pools as pool (pool.id)}
				<PoolCard {pool} holds={holdsOf(pool)} {nodeName} onedit={openEdit} />
			{/each}
		</div>
	{/if}
</Panel>

{#key dialogKey}
	{#if dialogKey > 0}
		<PoolDialog bind:open={dialogOpen} candidates={overview.candidates} pool={dialogPool} />
	{/if}
{/key}
