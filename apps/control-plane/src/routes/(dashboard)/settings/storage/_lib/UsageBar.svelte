<script lang="ts">
	import { formatBytes } from '../../../_lib/format.js';
	import { usedPercent } from './pools.js';

	/** The disk fill bar from the storage page, for one disk inside a pool. */
	let { sizeBytes, freeBytes }: { sizeBytes: number | null; freeBytes: number | null } = $props();
	const used = $derived(usedPercent({ sizeBytes, freeBytes }));
</script>

{#if sizeBytes}
	<div class="flex items-center gap-2">
		<div class="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" title="{used}% used">
			<div class="h-full bg-brand" style="width: {used}%"></div>
		</div>
		<span class="shrink-0 text-xs text-muted-foreground">
			{formatBytes(freeBytes)} free of {formatBytes(sizeBytes)}
		</span>
	</div>
{:else}
	<span class="text-xs text-muted-foreground">Capacity not reported yet</span>
{/if}
