<script lang="ts">
	import BellIcon from '@lucide/svelte/icons/bell';
	import { Button } from '#lib/components/ui/button/index.js';
	import { inbox } from './store.svelte.js';

	/**
	 * The bell in the dashboard header. The badge counts unread notifications plus notices that
	 * warn or ask for a decision; a spinning ring means work is running (click opens Activity).
	 */
	const label = $derived(
		[
			inbox.unread > 0 ? `${inbox.unread} unread` : null,
			inbox.attentionCount > 0 ? `${inbox.attentionCount} need attention` : null,
			inbox.runningCount > 0 ? `${inbox.runningCount} running` : null
		]
			.filter(Boolean)
			.join(', ')
	);
	const critical = $derived(inbox.notices.some((n) => n.severity === 'critical'));

	function open() {
		if (inbox.open) {
			inbox.open = false;
			return;
		}
		inbox.show(inbox.badge === 0 && inbox.runningCount > 0 ? 'activity' : 'inbox');
	}
</script>

<Button
	variant="ghost"
	size="icon"
	class="relative"
	onclick={open}
	aria-label={label ? `Notifications: ${label}` : 'Notifications'}
	title={label || 'Notifications'}
>
	{#if inbox.runningCount > 0}
		<span
			class="absolute inset-1 animate-spin rounded-full border-2 border-info/15 border-t-info [animation-duration:1.4s] motion-reduce:animate-none"
			aria-hidden="true"
		></span>
	{/if}
	<BellIcon class="size-4" />
	{#if inbox.badge > 0}
		<span
			class="absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none font-semibold tabular-nums ring-2 ring-background {critical
				? 'bg-destructive text-white'
				: 'bg-brand text-brand-foreground'}"
		>
			{inbox.badge > 99 ? '99+' : inbox.badge}
		</span>
	{/if}
</Button>
