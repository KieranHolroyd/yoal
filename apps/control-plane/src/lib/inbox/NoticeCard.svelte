<script lang="ts">
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import InfoIcon from '@lucide/svelte/icons/info';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import XIcon from '@lucide/svelte/icons/x';
	import type { NoticeView } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import { severityTone, toneClass } from './format.js';
	import { inbox } from './store.svelte.js';
	import { toast } from './toast.js';

	/**
	 * A standing condition ("an update is ready", "this organisation is suspended"). Unlike a
	 * notification it is not an event: it stays until the condition clears, or until the person
	 * hides it (only when it is dismissible, and only until its version changes).
	 */
	let {
		notice,
		variant = 'card',
		onnavigate
	}: {
		notice: NoticeView;
		variant?: 'card' | 'banner';
		onnavigate?: () => void;
	} = $props();

	const tone = $derived(toneClass[severityTone[notice.severity]]);
	const Icon = $derived(
		notice.severity === 'critical'
			? CircleAlertIcon
			: notice.severity === 'warning'
				? TriangleAlertIcon
				: notice.severity === 'success'
					? CircleCheckIcon
					: InfoIcon
	);
	const frame = $derived(
		notice.severity === 'critical'
			? 'border-destructive/30 bg-destructive/5'
			: notice.severity === 'warning'
				? 'border-warning/30 bg-warning/5'
				: notice.severity === 'success'
					? 'border-success/30 bg-success/5'
					: 'border-info/25 bg-info/5'
	);

	async function dismiss() {
		try {
			await inbox.dismissNotice(notice);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not hide it.', { record: false });
		}
	}
</script>

<div
	class="flex items-start gap-3 rounded-lg border {frame} {variant === 'banner'
		? 'px-4 py-2.5'
		: 'px-3 py-2.5'}"
	role={notice.severity === 'critical' ? 'alert' : 'status'}
>
	<Icon class="mt-0.5 size-4 shrink-0 {tone.text}" aria-hidden="true" />
	<div class="min-w-0 flex-1 {variant === 'banner' ? 'sm:flex sm:items-center sm:gap-3' : ''}">
		<div class="min-w-0 flex-1">
			<p class="text-sm leading-snug font-medium">{notice.title}</p>
			<p class="mt-0.5 text-xs text-pretty text-muted-foreground">{notice.body}</p>
		</div>
		{#if notice.href && notice.actionLabel}
			<Button
				href={notice.href}
				size="xs"
				variant={notice.severity === 'critical' || notice.severity === 'warning'
					? 'default'
					: 'outline'}
				class="mt-2 shrink-0 {variant === 'banner' ? 'sm:mt-0' : ''}"
				onclick={() => onnavigate?.()}
			>
				{notice.actionLabel}
			</Button>
		{/if}
	</div>
	{#if notice.dismissible}
		<Button
			variant="ghost"
			size="icon-xs"
			class="-mt-0.5 -mr-1 shrink-0 text-muted-foreground"
			onclick={dismiss}
			title="Hide until something changes"
		>
			<XIcon />
			<span class="sr-only">Hide</span>
		</Button>
	{/if}
</div>
