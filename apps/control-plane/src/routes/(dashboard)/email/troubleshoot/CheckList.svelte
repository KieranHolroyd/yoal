<script lang="ts">
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import type { EmailCheck } from '@yoal/contracts';
	import CheckRow from './CheckRow.svelte';
	import { passedLabel, splitChecks } from './checks.js';

	/** Problems stay open; what is fine folds into one line. `open` shows everything in order. */
	let { checks, open = false }: { checks: EmailCheck[]; open?: boolean } = $props();
	const parts = $derived(splitChecks(checks));
</script>

{#if open}
	<ul class="divide-y">
		{#each checks as check (check.id)}<CheckRow {check} />{/each}
	</ul>
{:else}
	{#if parts.attention.length > 0}
		<ul class="divide-y">
			{#each parts.attention as check (check.id)}<CheckRow {check} />{/each}
		</ul>
	{/if}
	{#if parts.fine.length > 0}
		<details class="group {parts.attention.length > 0 ? 'border-t' : ''}">
			<summary
				class="flex cursor-pointer list-none items-center gap-2.5 px-4 py-3 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
			>
				<ChevronRightIcon
					class="size-4 shrink-0 transition-transform group-open:rotate-90"
					aria-hidden="true"
				/>
				{passedLabel(parts.fine)}
			</summary>
			<ul class="divide-y border-t">
				{#each parts.fine as check (check.id)}<CheckRow {check} />{/each}
			</ul>
		</details>
	{/if}
{/if}
