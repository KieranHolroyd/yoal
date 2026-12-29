<script lang="ts">
	import type { ExplainResult } from '@yoal/studio/protocol';
	import { Button } from '#lib/components/ui/button/index.js';
	import { maxCost, planTree } from './plan.js';
	import PlanNodeRow from './PlanNodeRow.svelte';
	import PlanTree from './PlanTree.svelte';

	/** An explain result as a plan tree (D413), with the raw JSON one click away. */
	let { plan }: { plan: ExplainResult } = $props();

	const nodes = $derived(plan.format === 'json' ? planTree(plan.plan) : null);
	const max = $derived(nodes ? maxCost(nodes) : null);
	let raw = $state(false);
</script>

<div class="space-y-2">
	{#if nodes}
		<div class="flex items-center justify-between gap-2">
			<p class="text-xs text-muted-foreground">
				Explain does not run the statement unless it says ANALYZE.{max === null ? '' : " Bars compare each node's cost."}
			</p>
			<Button variant="ghost" size="xs" onclick={() => (raw = !raw)}>
				{raw ? 'Plan tree' : 'Raw JSON'}
			</Button>
		</div>
	{/if}
	{#if nodes && !raw}
		<ul class="space-y-0.5">
			{#each nodes as node, index (index)}
				<PlanNodeRow {node} {max} />
			{/each}
		</ul>
	{:else if plan.format === 'json'}
		<PlanTree value={plan.plan} />
	{:else}
		<pre class="font-mono text-xs whitespace-pre">{typeof plan.plan === 'string'
				? plan.plan
				: JSON.stringify(plan.plan, null, 2)}</pre>
	{/if}
</div>
