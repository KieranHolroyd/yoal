<script lang="ts">
	import type { NodeDrainItemKind, NodeDrainItemState, NodeDrainReport } from '@yoal/contracts';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import type { Tone } from '#lib/status.js';

	/**
	 * What a draining node still holds and what the drain is doing about each (D271). A drain moves
	 * work off; maintenance mode (D452) keeps it and only stops new placements, so the copy says so.
	 */
	let { report }: { report: NodeDrainReport } = $props();

	const kindLabel: Record<NodeDrainItemKind, string> = {
		app: 'App',
		database: 'Database',
		'database-replica': 'Read replica',
		storage: 'Storage',
		volume: 'App volume',
		project: 'Project'
	};
	const stateTone: Record<NodeDrainItemState, Tone> = {
		moving: 'info',
		waiting: 'neutral',
		blocked: 'warning'
	};
	const blocked = $derived(report.items.filter((item) => item.state === 'blocked').length);
</script>

{#if report.clear}
	<p class="flex items-center gap-1.5 text-xs text-muted-foreground">
		<CircleCheckIcon class="size-3.5 shrink-0 text-success" />
		Drained: nothing Yoal manages is left on this node. It takes no new placements until you
		resume it.
	</p>
{:else}
	<div class="rounded-md border text-xs">
		<p class="border-b px-2.5 py-2 text-muted-foreground">
			Draining moves everything off this node: {report.items.length} left{blocked
				? `, ${blocked} need${blocked === 1 ? 's' : ''} you`
				: ''}. (Maintenance would keep it all here and only stop new placements.)
		</p>
		<ul class="divide-y">
			{#each report.items as item, index (`${item.kind}:${item.name}:${index}`)}
				<li class="flex flex-wrap items-start gap-x-2 gap-y-1 px-2.5 py-2">
					<StatusBadge status={item.state} tone={stateTone[item.state]} />
					<span class="text-muted-foreground">{kindLabel[item.kind]}</span>
					<span class="font-mono">{item.name}</span>
					<span class="basis-full text-muted-foreground">{item.detail}</span>
				</li>
			{/each}
		</ul>
	</div>
{/if}
