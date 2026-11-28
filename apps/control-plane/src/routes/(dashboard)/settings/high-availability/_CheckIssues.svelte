<script lang="ts">
	import CircleDashedIcon from '@lucide/svelte/icons/circle-dashed';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { checkRowKey, fixKindLabel, type CheckRow } from './_lib/ha-setup.js';

	/**
	 * The checks that still need something done, one card each: what was seen and the exact fix.
	 * The setup's steps show only these; the full list (passes included) is `_CheckList.svelte`.
	 */
	let { rows }: { rows: readonly CheckRow[] } = $props();

	const icons = {
		fail: CircleXIcon,
		warn: TriangleAlertIcon,
		skip: CircleDashedIcon,
		pass: CircleDashedIcon
	};
	const tone = {
		fail: 'text-destructive',
		warn: 'text-warning',
		skip: 'text-muted-foreground',
		pass: 'text-muted-foreground'
	};
</script>

<ul class="space-y-2">
	{#each rows as row, index (checkRowKey(row, index))}
		{@const Icon = icons[row.check.status]}
		<li
			class="rounded-md border px-3 py-2.5 {row.blocks
				? 'border-destructive/30 bg-destructive/5'
				: ''}"
			data-check={row.check.id}
			data-status={row.check.status}
		>
			<div class="flex items-start gap-2.5">
				<Icon class="mt-0.5 size-4 shrink-0 {tone[row.check.status]}" aria-hidden="true" />
				<div class="min-w-0 flex-1 space-y-1">
					<p class="flex flex-wrap items-center gap-1.5 text-sm font-medium">
						{row.check.title}
						{#if row.check.subject}
							<span class="font-mono text-xs font-normal text-muted-foreground"
								>{row.check.subject.name}</span
							>
						{/if}
						{#if row.check.status === 'skip'}
							<Badge variant="neutral">Not checked yet</Badge>
						{:else if row.clearedByApply}
							<Badge variant="outline">Cleared when you finish</Badge>
						{:else if !row.blocks}
							<Badge variant="outline">Does not block</Badge>
						{/if}
					</p>
					{#each row.check.evidence as line, lineIndex (lineIndex)}
						<p class="text-xs text-muted-foreground">{line}</p>
					{/each}
					{#if row.check.fix}
						<div class="pt-0.5 text-xs">
							<span class="font-medium">{fixKindLabel[row.check.fix.kind]}:</span>
							{#if row.check.fix.kind === 'command' || row.check.fix.kind === 'env'}
								<code class="mt-1 block rounded bg-muted px-2 py-1 font-mono break-all select-all"
									>{row.check.fix.value}</code
								>
							{:else}
								<span>{row.check.fix.value}</span>
							{/if}
						</div>
					{/if}
				</div>
			</div>
		</li>
	{/each}
</ul>
