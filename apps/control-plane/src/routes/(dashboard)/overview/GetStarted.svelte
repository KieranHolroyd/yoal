<script lang="ts">
	/*
	 * Step links come from the checklist in core (`onboardingChecklist`, D370); the resolver rule
	 * cannot follow a string from data, so link checks are relaxed here.
	 */
	/* eslint svelte/no-navigation-without-resolve: ['error', { ignoreLinks: true }] */
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleIcon from '@lucide/svelte/icons/circle';
	import RocketIcon from '@lucide/svelte/icons/rocket';
	import XIcon from '@lucide/svelte/icons/x';
	import type { OnboardingChecklist } from '@yoal/core';
	import { runAction } from '#lib/actions.js';
	import { toast } from '#lib/inbox/toast.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import Panel from '../_lib/Panel.svelte';

	/**
	 * The Overview's "Get started" card: one list instead of an empty state per panel. Hidden once
	 * every required step is done, or after the person dismisses it (kept in their preferences).
	 */
	let { checklist }: { checklist: OnboardingChecklist } = $props();

	const required = $derived(checklist.steps.filter((step) => !step.optional));
	const optional = $derived(checklist.steps.filter((step) => step.optional));
	/** The first undone required step gets the primary button. */
	const nextId = $derived(required.find((step) => !step.done)?.id ?? null);
	let pending = $state(false);

	async function dismiss() {
		pending = true;
		const result = await runAction('?/dismissGetStarted', {}, { toast: false });
		pending = false;
		if (result.type !== 'success') {
			toast.error('Could not hide the checklist. Please try again.');
			return;
		}
		toast.success('Get started hidden', {
			description: 'Everything on it stays one click away in Settings and Platform.',
			duration: 6000,
			action: {
				label: 'Undo',
				onClick: () => void runAction('?/restoreGetStarted', {}, { toast: false })
			}
		});
	}
</script>

{#snippet stepRow(step: OnboardingChecklist['steps'][number])}
	<li class="flex items-start gap-3 px-4 py-3">
		{#if step.done}
			<CircleCheckIcon class="mt-0.5 size-4 shrink-0 text-success" aria-label="Done" />
		{:else}
			<CircleIcon class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-label="To do" />
		{/if}
		<span class="min-w-0 flex-1">
			<span
				class="block text-sm font-medium {step.done ? 'text-muted-foreground line-through' : ''}"
				>{step.title}</span
			>
			<span class="block text-sm text-pretty text-muted-foreground">{step.description}</span>
		</span>
		{#if !step.done && step.href}
			<Button
				href={step.href}
				size="sm"
				variant={step.id === nextId ? 'default' : 'outline'}
				class="shrink-0"
			>
				{step.actionLabel}
				<ArrowRightIcon />
			</Button>
		{/if}
	</li>
{/snippet}

<Panel
	title="Get started"
	icon={RocketIcon}
	description="{checklist.done} of {checklist.total} done. Each step opens the page that does it."
	flush
>
	{#snippet actions()}
		<Button
			variant="ghost"
			size="icon-sm"
			onclick={dismiss}
			disabled={pending}
			aria-label="Dismiss the Get started checklist"
		>
			<XIcon />
		</Button>
	{/snippet}
	<div class="border-b px-4 py-2">
		<Progress
			value={checklist.total > 0 ? (checklist.done / checklist.total) * 100 : 0}
			class="h-1.5"
			aria-label="{checklist.done} of {checklist.total} steps done"
		/>
	</div>
	<ol class="divide-y">
		{#each required as step (step.id)}
			{@render stepRow(step)}
		{/each}
	</ol>
	{#if optional.length > 0}
		<div
			class="flex items-center gap-2 border-t bg-muted/30 px-4 py-2 text-xs text-muted-foreground"
		>
			<Badge variant="outline" class="font-normal">Optional</Badge>
			For the people who run this install.
		</div>
		<ul class="divide-y border-t">
			{#each optional as step (step.id)}
				{@render stepRow(step)}
			{/each}
		</ul>
	{/if}
</Panel>
