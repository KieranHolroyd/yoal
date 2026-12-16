<script lang="ts">
	import ArchiveIcon from '@lucide/svelte/icons/archive';
	import AlarmClockIcon from '@lucide/svelte/icons/alarm-clock';
	import CheckIcon from '@lucide/svelte/icons/check';
	import MailIcon from '@lucide/svelte/icons/mail';
	import type { NotificationView } from '@yoal/contracts';
	import { goto } from '$app/navigation';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import { ago, severityTone, toneClass, topicIcon } from './format.js';
	import { inbox } from './store.svelte.js';
	import { toast } from './toast.js';

	/** One notification: unread dot, what happened, where, and quick read/snooze/archive. */
	let {
		notification,
		now,
		selectable = false,
		selected = false,
		onselect,
		onnavigate
	}: {
		notification: NotificationView;
		now: number;
		selectable?: boolean;
		selected?: boolean;
		onselect?: (on: boolean) => void;
		onnavigate?: () => void;
	} = $props();

	const tone = $derived(toneClass[severityTone[notification.severity]]);
	const Icon = $derived(topicIcon(notification.topic));
	const unread = $derived(!notification.readAt);

	async function run(fn: () => Promise<unknown>, failure: string) {
		try {
			await fn();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : failure, { record: false });
		}
	}

	async function open(event: MouseEvent) {
		if (!notification.href) return;
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1) return;
		event.preventDefault();
		if (unread) void run(() => inbox.mark([notification.id], 'read'), 'Could not mark it read.');
		onnavigate?.();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- server-supplied in-app path (safeHref on the server)
		await goto(notification.href);
	}

	function snoozeFor(hours: number) {
		void run(
			() => inbox.snooze([notification.id], new Date(Date.now() + hours * 3_600_000)),
			'Could not snooze it.'
		);
	}

	function tomorrowMorning(): Date {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a one-off value, not state
		const date = new Date();
		date.setDate(date.getDate() + 1);
		date.setHours(9, 0, 0, 0);
		return date;
	}
</script>

<div
	class="group relative flex gap-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-muted/50 {inbox.flash ===
	notification.id
		? 'yoal-flash'
		: ''} {selected ? 'bg-muted/60' : ''}"
>
	{#if selectable}
		<input
			type="checkbox"
			class="mt-1.5 size-3.5 shrink-0 accent-[var(--color-brand)]"
			checked={selected}
			onchange={(event) => onselect?.(event.currentTarget.checked)}
			aria-label="Select {notification.title}"
		/>
	{/if}
	<span
		class="relative mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md ring-1 ring-inset {tone.tile}"
		aria-hidden="true"
	>
		<Icon class="size-3.5" />
		{#if unread}
			<span class="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-brand ring-2 ring-popover"
			></span>
		{/if}
	</span>
	<div class="min-w-0 flex-1">
		<div class="flex items-start justify-between gap-2">
			<div class="min-w-0">
				{#if notification.href}
					<!-- eslint-disable svelte/no-navigation-without-resolve -- server-supplied in-app path (safeHref on the server) -->
					<a
						href={notification.href}
						onclick={open}
						class="line-clamp-2 text-sm leading-snug hover:underline {unread
							? 'font-semibold'
							: 'font-medium text-foreground/85'}"
					>
						{notification.title}
					</a>
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
				{:else}
					<p
						class="line-clamp-2 text-sm leading-snug {unread
							? 'font-semibold'
							: 'font-medium text-foreground/85'}"
					>
						{notification.title}
					</p>
				{/if}
				{#if notification.body}
					<p class="mt-0.5 line-clamp-3 text-xs text-pretty text-muted-foreground">
						{notification.body}
					</p>
				{/if}
			</div>
			<span
				class="shrink-0 pt-0.5 text-[11px] whitespace-nowrap text-muted-foreground"
				title={new Date(notification.updatedAt).toLocaleString()}
			>
				{ago(notification.updatedAt, now)}
			</span>
		</div>
		<div
			class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground"
		>
			{#if notification.count > 1}
				<span class="rounded-full bg-muted px-1.5 py-px font-medium tabular-nums"
					>×{notification.count}</span
				>
			{/if}
			{#if notification.orgName}
				<span class="truncate">{notification.orgName}</span>
			{/if}
			{#each notification.actions as action (action.href)}
				<!-- eslint-disable svelte/no-navigation-without-resolve -- server-supplied in-app path (safeHref on the server) -->
				<a
					href={action.href}
					class="font-medium text-brand hover:underline"
					onclick={() => onnavigate?.()}>{action.label}</a
				>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
			{/each}
			<span
				class="ml-auto flex items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
			>
				<Button
					variant="ghost"
					size="icon-sm"
					class="size-6"
					title={unread ? 'Mark read' : 'Mark unread'}
					onclick={() =>
						run(
							() => inbox.mark([notification.id], unread ? 'read' : 'unread'),
							'Could not change it.'
						)}
				>
					{#if unread}<CheckIcon class="size-3.5" />{:else}<MailIcon class="size-3.5" />{/if}
					<span class="sr-only">{unread ? 'Mark read' : 'Mark unread'}</span>
				</Button>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<Button {...props} variant="ghost" size="icon-sm" class="size-6" title="Snooze">
								<AlarmClockIcon class="size-3.5" />
								<span class="sr-only">Snooze</span>
							</Button>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content align="end" class="w-44">
						<DropdownMenu.Label>Remind me</DropdownMenu.Label>
						<DropdownMenu.Item onclick={() => snoozeFor(1)}>In 1 hour</DropdownMenu.Item>
						<DropdownMenu.Item onclick={() => snoozeFor(4)}>In 4 hours</DropdownMenu.Item>
						<DropdownMenu.Item
							onclick={() =>
								run(
									() => inbox.snooze([notification.id], tomorrowMorning()),
									'Could not snooze it.'
								)}>Tomorrow morning</DropdownMenu.Item
						>
						<DropdownMenu.Item onclick={() => snoozeFor(24 * 7)}>Next week</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Root>
				<Button
					variant="ghost"
					size="icon-sm"
					class="size-6"
					title="Archive"
					onclick={() =>
						run(() => inbox.mark([notification.id], 'archive'), 'Could not archive it.')}
				>
					<ArchiveIcon class="size-3.5" />
					<span class="sr-only">Archive</span>
				</Button>
			</span>
		</div>
	</div>
</div>

<style>
	.yoal-flash {
		animation: yoal-flash 1.6s ease-out;
	}
	@keyframes yoal-flash {
		0% {
			background-color: color-mix(in oklab, var(--color-brand, currentColor) 14%, transparent);
		}
		100% {
			background-color: transparent;
		}
	}
</style>
