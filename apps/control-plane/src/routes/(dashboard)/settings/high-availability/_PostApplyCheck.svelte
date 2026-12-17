<script lang="ts">
	import { browser } from '$app/env';
	import { invalidateAll } from '$app/navigation';
	import { createQuery } from '@tanstack/svelte-query';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleDashedIcon from '@lucide/svelte/icons/circle-dashed';
	import CircleMinusIcon from '@lucide/svelte/icons/circle-minus';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import type { HaVerifyCheckStatus, HaVerifyView } from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { fetchJson } from '#lib/query.js';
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

	// Only this run's record is re-read every few seconds until it is decided (it finishes
	// server-side), not the whole HA page load. The page data is refreshed once when it is decided.
	const polled = createQuery(() => ({
		queryKey: ['ha-verify', verification.id] as const,
		queryFn: ({ signal }) =>
			fetchJson<HaVerifyView | null>('/api/v1/ha/verify', { signal, cache: 'no-store' }),
		enabled: browser && verification.state === 'running',
		refetchInterval: (query: { state: { data?: HaVerifyView | null } }) =>
			query.state.data && query.state.data.state !== 'running' ? false : 4_000,
		retry: false
	}));
	// Only while the page's own run is still running: a cached answer must not outlive a revert.
	const latest = $derived(
		verification.state === 'running' && polled.data?.id === verification.id ? polled.data : verification
	);
	$effect(() => {
		if (verification.state !== 'running' || !polled.data) return;
		if (polled.data.id === verification.id && polled.data.state !== 'running') void invalidateAll();
	});

	const state = $derived(STATE[latest.state]);
	const what = $derived(verification.kind === 'flags' ? 'Turn on' : 'Apply');

	function revert() {
		askConfirm({
			title: 'Revert this HA change?',
			description: latest.revertSummary,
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
		<StatusBadge status={latest.state} label={state.label} tone={state.tone} />
		<span class="text-xs text-muted-foreground" title={formatDateTime(latest.startedAt)}>
			started {formatRelative(latest.startedAt)}
		</span>
		{#if latest.state === 'running'}
			<LoaderCircleIcon class="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
		{/if}
	</div>
	<ul class="space-y-2 px-5 py-3 sm:px-6" aria-live="polite">
		{#each latest.checks as check (check.id)}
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
	{#if latest.canRevert}
		<div
			class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t bg-muted/30 px-5 py-3 text-xs sm:px-6"
		>
			<span class="text-pretty text-muted-foreground">{latest.revertSummary}</span>
			<Button size="sm" variant="destructive" disabled={!canRevert} onclick={revert}>Revert</Button>
		</div>
	{/if}
</section>
