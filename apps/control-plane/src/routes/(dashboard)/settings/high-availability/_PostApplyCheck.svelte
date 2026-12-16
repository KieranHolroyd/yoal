<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleDashedIcon from '@lucide/svelte/icons/circle-dashed';
	import CircleMinusIcon from '@lucide/svelte/icons/circle-minus';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import type { HaVerifyCheckStatus, HaVerifyView } from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import type { Tone } from '#lib/status.js';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';

	/**
	 * The smoke test after Turn on or Apply (D451): a reconcile pass, the updater, the standby's
	 * heartbeat. While it runs the page re-reads itself; a failed run offers a one-click revert of
	 * exactly what the step changed.
	 */
	let { verification, canRevert }: { verification: HaVerifyView; canRevert: boolean } = $props();

	const STATE: Record<HaVerifyView['state'], { label: string; tone: Tone }> = {
		running: { label: 'Checking', tone: 'info' },
		passed: { label: 'Passed', tone: 'success' },
		failed: { label: 'Failed', tone: 'danger' },
		reverted: { label: 'Reverted', tone: 'neutral' }
	};
	const ICON: Record<HaVerifyCheckStatus, typeof CircleCheckIcon> = {
		pending: CircleDashedIcon,
		pass: CircleCheckIcon,
		fail: CircleXIcon,
		skip: CircleMinusIcon
	};
	const ICON_CLASS: Record<HaVerifyCheckStatus, string> = {
		pending: 'text-muted-foreground',
		pass: 'text-success',
		fail: 'text-destructive',
		skip: 'text-muted-foreground'
	};

	const state = $derived(STATE[verification.state]);
	const what = $derived(verification.kind === 'flags' ? 'Turn on' : 'Apply');

	// Re-read the page every few seconds until the run is decided (it finishes server-side).
	$effect(() => {
		if (verification.state !== 'running') return;
		const timer = setInterval(() => void invalidateAll(), 4_000);
		return () => clearInterval(timer);
	});

	function revert() {
		askConfirm({
			title: 'Revert this HA change?',
			description: verification.revertSummary,
			confirmLabel: 'Revert',
			tone: 'danger',
			action: '?/revertHaChange',
			fields: { id: verification.id }
		});
	}
</script>

<section class="rounded-xl border bg-card text-sm shadow-xs" aria-labelledby="ha-post-apply-title">
	<div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-5 pt-4 sm:px-6">
		<h3 id="ha-post-apply-title" class="font-medium">After {what}</h3>
		<StatusBadge status={verification.state} label={state.label} tone={state.tone} />
		<span class="text-xs text-muted-foreground" title={formatDateTime(verification.startedAt)}>
			started {formatRelative(verification.startedAt)}
		</span>
		{#if verification.state === 'running'}
			<LoaderCircleIcon class="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
		{/if}
	</div>
	<ul class="space-y-2 px-5 py-3 sm:px-6" aria-live="polite">
		{#each verification.checks as check (check.id)}
			{@const Icon = ICON[check.status]}
			<li class="flex gap-2.5">
				<Icon class="mt-0.5 size-4 shrink-0 {ICON_CLASS[check.status]}" aria-hidden="true" />
				<div class="min-w-0">
					<p class="font-medium">{check.title}</p>
					<p class="text-xs text-pretty text-muted-foreground">{check.detail}</p>
				</div>
			</li>
		{:else}
			<li class="text-xs text-muted-foreground">Waiting for the control plane to come back…</li>
		{/each}
	</ul>
	{#if verification.canRevert}
		<div
			class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t bg-muted/30 px-5 py-3 text-xs sm:px-6"
		>
			<span class="text-pretty text-muted-foreground">{verification.revertSummary}</span>
			<Button size="sm" variant="destructive" disabled={!canRevert} onclick={revert}>Revert</Button>
		</div>
	{/if}
</section>
