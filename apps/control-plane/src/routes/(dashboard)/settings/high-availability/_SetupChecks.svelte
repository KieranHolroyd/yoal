<script lang="ts">
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import type { HaInitPlanView } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import CheckIssues from './_CheckIssues.svelte';
	import CheckList from './_CheckList.svelte';
	import type { CheckRow } from './_lib/ha-setup.js';

	/**
	 * The setup's Checks step: only what still stops the profile, each with its fix. Warnings and
	 * the full list (the same as `yoal ha preflight`) sit behind a disclosure, so a healthy install
	 * shows one line.
	 */
	let {
		view,
		rows,
		waiting,
		refreshing,
		onrefresh
	}: {
		view: HaInitPlanView;
		/** The rows this step owns (machines, traffic and feature rows live in their own steps). */
		rows: readonly CheckRow[];
		/** How many entries only pass once the features are on. */
		waiting: number;
		refreshing: boolean;
		onrefresh: () => void;
	} = $props();

	const blocking = $derived(rows.filter((row) => row.blocks));
	const notes = $derived(rows.filter((row) => !row.blocks && row.check.status !== 'pass'));
	const passing = $derived(view.preflight.checks.filter((check) => check.status === 'pass').length);
	let showNotes = $state(false);
	let showAll = $state(false);
</script>

<div class="space-y-4">
	{#if waiting > 0}
		<p class="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
			{waiting} check{waiting === 1 ? '' : 's'} can only pass once the features are on. Do the step above
			first; this list is checked again afterwards.
		</p>
	{/if}

	{#if blocking.length === 0}
		<p class="flex items-center gap-2 text-sm">
			<CircleCheckIcon class="size-4 text-success" aria-hidden="true" />
			{view.plan.profile === 'single'
				? 'Nothing depends on a high availability feature any more.'
				: 'Nothing here is blocking the setup.'}
		</p>
	{:else}
		<p class="text-sm text-muted-foreground">
			{view.plan.profile === 'single'
				? 'These still depend on a high availability feature. Each one names its own way back.'
				: 'Fix these, then check again. Each one says what was found and exactly what to change.'}
		</p>
		<CheckIssues rows={blocking} />
	{/if}

	<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
		<Button size="sm" variant="outline" disabled={refreshing} onclick={onrefresh}>
			<RefreshCwIcon class={refreshing ? 'animate-spin' : ''} />
			{refreshing ? 'Checking…' : 'Check again'}
		</Button>
		{#if notes.length > 0}
			<button
				type="button"
				class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
				aria-expanded={showNotes}
				onclick={() => (showNotes = !showNotes)}
			>
				<ChevronRightIcon class="size-3 transition-transform {showNotes ? 'rotate-90' : ''}" />
				{notes.length} thing{notes.length === 1 ? '' : 's'} worth knowing (not blocking)
			</button>
		{/if}
		<button
			type="button"
			class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
			aria-expanded={showAll}
			onclick={() => (showAll = !showAll)}
		>
			<ChevronRightIcon class="size-3 transition-transform {showAll ? 'rotate-90' : ''}" />
			Every check ({passing} passing)
		</button>
	</div>

	{#if showNotes && notes.length > 0}
		<CheckIssues rows={notes} />
	{/if}
	{#if showAll}
		<CheckList
			profile={view.plan.profile}
			checks={view.preflight.checks}
			blockers={view.blockers}
		/>
	{/if}
</div>
