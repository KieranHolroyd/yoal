<script lang="ts">
	import Self from './PlanNodeRow.svelte';
	import type { PlanNode } from './plan.js';

	/** One plan node and its children; the bar shows its share of the most expensive node. */
	let { node, max, depth = 0 }: { node: PlanNode; max: number | null; depth?: number } = $props();

	const numberFormat = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });
	const share = $derived(max && node.cost !== null ? Math.max(2, (node.cost / max) * 100) : 0);
</script>

<li class="relative">
	<div class="rounded px-1.5 py-1 hover:bg-muted/60">
		<div class="flex items-baseline justify-between gap-3">
			<span class="font-mono text-xs font-medium">{node.label}</span>
			<span class="shrink-0 font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
				{#if node.cost !== null}cost {numberFormat.format(node.cost)}{/if}
				{#if node.rows !== null}{node.cost !== null ? ' · ' : ''}{numberFormat.format(node.rows)} rows{/if}
			</span>
		</div>
		{#if share > 0}
			<div class="mt-0.5 h-1 rounded bg-muted" aria-hidden="true">
				<div
					class="h-1 rounded {share > 66 ? 'bg-destructive/70' : share > 33 ? 'bg-warning/70' : 'bg-primary/50'}"
					style:width="{share}%"
				></div>
			</div>
		{/if}
		{#each node.detail as line, index (index)}
			<p class="font-mono text-[0.6875rem] break-all text-muted-foreground">{line}</p>
		{/each}
	</div>
	{#if node.children.length > 0}
		<ul class="ml-3 border-l pl-2">
			{#each node.children as child, index (index)}
				<Self node={child} {max} depth={depth + 1} />
			{/each}
		</ul>
	{/if}
</li>
