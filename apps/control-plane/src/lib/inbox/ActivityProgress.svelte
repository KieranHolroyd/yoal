<script lang="ts">
	import CheckIcon from '@lucide/svelte/icons/check';
	import XIcon from '@lucide/svelte/icons/x';
	import type { ActivityView } from '@yoal/contracts';
	import { isTerminalActivity } from '@yoal/contracts';
	import { percent, statusTone, toneClass } from './format.js';

	/**
	 * A job's progress: a bar (items or steps) and, when the source has phases, the step rail.
	 * Indeterminate work shows a moving stripe instead of a made-up percentage.
	 */
	let {
		activity,
		steps = true,
		compact = false
	}: {
		activity: Pick<ActivityView, 'status' | 'progress' | 'steps'>;
		steps?: boolean;
		compact?: boolean;
	} = $props();

	const value = $derived(percent(activity));
	const tone = $derived(toneClass[statusTone[activity.status]]);
	const finished = $derived(isTerminalActivity(activity.status));
</script>

<div class="space-y-2">
	<div
		class="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
		role="progressbar"
		aria-valuemin={0}
		aria-valuemax={100}
		aria-valuenow={value ?? undefined}
		aria-label="Progress"
	>
		{#if value !== null}
			<div
				class="h-full rounded-full transition-[width] duration-500 ease-out {tone.bar}"
				style="width: {Math.max(value, finished ? 100 : 3)}%"
			></div>
		{:else if !finished}
			<div class="yoal-indeterminate absolute inset-y-0 w-1/3 rounded-full {tone.bar}"></div>
		{:else}
			<div class="h-full w-full rounded-full {tone.bar}"></div>
		{/if}
	</div>
	{#if steps && activity.steps && activity.steps.length > 1 && !compact}
		<ol class="flex flex-wrap items-center gap-x-1 gap-y-1 text-[11px]" aria-label="Steps">
			{#each activity.steps as step, index (step.key)}
				<li class="flex items-center gap-1">
					<span
						class="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 ring-1 ring-inset {step.state ===
						'done'
							? 'text-success ring-success/25'
							: step.state === 'running'
								? 'bg-info/10 font-medium text-info ring-info/30'
								: step.state === 'failed'
									? 'bg-destructive/10 text-destructive ring-destructive/30'
									: 'text-muted-foreground ring-border'}"
						aria-current={step.state === 'running' ? 'step' : undefined}
					>
						{#if step.state === 'done'}
							<CheckIcon class="size-3" aria-hidden="true" />
						{:else if step.state === 'failed'}
							<XIcon class="size-3" aria-hidden="true" />
						{:else if step.state === 'running'}
							<span class="relative flex size-1.5" aria-hidden="true">
								<span class="absolute size-full animate-ping rounded-full bg-info opacity-60"
								></span>
								<span class="relative size-1.5 rounded-full bg-info"></span>
							</span>
						{/if}
						{step.label}
					</span>
					{#if index < activity.steps.length - 1}
						<span class="h-px w-2 bg-border" aria-hidden="true"></span>
					{/if}
				</li>
			{/each}
		</ol>
	{/if}
</div>

<style>
	.yoal-indeterminate {
		animation: yoal-indeterminate 1.4s ease-in-out infinite;
	}
	@keyframes yoal-indeterminate {
		0% {
			left: -33%;
		}
		100% {
			left: 100%;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.yoal-indeterminate {
			animation: none;
			left: 0;
			width: 100%;
			opacity: 0.5;
		}
	}
</style>
