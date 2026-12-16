<script lang="ts">
	/**
	 * A numbered list of steps for an empty state's `steps` slot (D366): a title and one line each.
	 * Steps that need more (a code block, a button) use their own markup in the same slot.
	 */
	let { steps }: { steps: Array<{ title: string; body?: string }> } = $props();
</script>

<ol class="space-y-3">
	{#each steps as step, index (index)}
		<li class="flex gap-3">
			<span
				class="flex size-6 shrink-0 items-center justify-center rounded-full border font-mono text-xs"
				aria-hidden="true">{index + 1}</span
			>
			<span class="min-w-0">
				<span class="font-medium">{step.title}</span>
				{#if step.body}<span class="block text-muted-foreground">{step.body}</span>{/if}
			</span>
		</li>
	{/each}
</ol>
