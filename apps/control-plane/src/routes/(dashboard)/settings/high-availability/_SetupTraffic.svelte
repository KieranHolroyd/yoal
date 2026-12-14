<script lang="ts">
	import { untrack } from 'svelte';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import CheckIssues from './_CheckIssues.svelte';
	import SetupBalancer from './_SetupBalancer.svelte';
	import {
		steeringChoice,
		steeringChoices,
		type BalancerTargets,
		type CheckRow
	} from './_lib/ha-setup.js';

	/**
	 * The setup's Traffic step: how visitors reach a healthy machine when another is down. One
	 * question in plain words (the steering driver), the common answers first, the rest behind
	 * "More options". A driver this build cannot run is listed but cannot be chosen.
	 */
	let {
		options,
		value,
		recommended,
		available,
		rows,
		balancer = null,
		disabled = false,
		onselect
	}: {
		/** The drivers the plan offers. */
		options: readonly string[];
		value: string | null;
		recommended: string | null;
		available: Readonly<Record<string, boolean>>;
		rows: readonly CheckRow[];
		/** The origins and probe for `external-lb`; null when the operator may not list machines. */
		balancer?: BalancerTargets | null;
		disabled?: boolean;
		onselect: (id: string) => void;
	} = $props();

	const offered = $derived(
		// Known choices in this page's order, then anything the plan offers that it does not know.
		[
			...steeringChoices.filter((choice) => options.includes(choice.id)),
			...options
				.filter((id) => !steeringChoices.some((choice) => choice.id === id))
				.map(steeringChoice)
		]
	);
	const common = $derived(offered.filter((choice) => choice.common));
	const more = $derived(offered.filter((choice) => !choice.common));
	// Open from the start when the saved choice is one of the longer list.
	let showMore = $state(
		untrack(() => value !== null && !steeringChoices.find((choice) => choice.id === value)?.common)
	);
	const failing = $derived(rows.filter((row) => row.check.status !== 'pass'));
	const chosen = $derived(value ? steeringChoice(value) : null);
</script>

{#snippet card(choice: (typeof steeringChoices)[number])}
	{@const runs = available[choice.id] !== false}
	<label
		class="flex flex-col gap-1 rounded-lg border p-3 text-sm transition-colors has-[:checked]:border-primary has-[:checked]:bg-primary/5 {runs &&
		!disabled
			? 'cursor-pointer hover:bg-muted/40'
			: 'opacity-60'}"
		data-driver={choice.id}
	>
		<span class="flex flex-wrap items-center gap-2 font-medium">
			<input
				type="radio"
				name="ha-steering"
				class="size-4"
				value={choice.id}
				checked={value === choice.id}
				disabled={!runs || disabled}
				onchange={() => onselect(choice.id)}
			/>
			{choice.title}
			{#if choice.id === recommended}<Badge variant="outline">Most common</Badge>{/if}
			{#if !runs}<Badge variant="neutral">Not in this release yet</Badge>{/if}
		</span>
		<span class="text-xs text-muted-foreground">{choice.summary}</span>
	</label>
{/snippet}

<div class="space-y-4">
	<p class="text-sm text-muted-foreground">
		Every member can answer any request. Something still has to send visitors to a machine that is
		up. Choose what does that for you.
	</p>

	<fieldset class="grid gap-3 lg:grid-cols-3">
		<legend class="sr-only">How visitors reach your machines</legend>
		{#each common as choice (choice.id)}{@render card(choice)}{/each}
	</fieldset>

	{#if more.length > 0}
		<div>
			<button
				type="button"
				class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
				aria-expanded={showMore}
				onclick={() => (showMore = !showMore)}
			>
				<ChevronRightIcon class="size-3 transition-transform {showMore ? 'rotate-90' : ''}" />
				More options
			</button>
			{#if showMore}
				<fieldset class="mt-2 grid gap-3 lg:grid-cols-3">
					<legend class="sr-only">More ways to steer traffic</legend>
					{#each more as choice (choice.id)}{@render card(choice)}{/each}
				</fieldset>
			{/if}
		</div>
	{/if}

	{#if chosen?.youDo}
		<p class="rounded-md border bg-muted/30 px-3 py-2 text-xs">
			<span class="font-medium">Your part:</span>
			{chosen.youDo}
		</p>
	{/if}

	{#if value === 'external-lb' && balancer}
		<SetupBalancer {balancer} />
	{/if}

	{#if failing.length > 0}
		<CheckIssues rows={failing} />
	{/if}
</div>
