<script lang="ts">
	import ActivityIcon from '@lucide/svelte/icons/activity';
	import BellOffIcon from '@lucide/svelte/icons/bell-off';
	import CheckCheckIcon from '@lucide/svelte/icons/check-check';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import InboxIcon from '@lucide/svelte/icons/inbox';
	import InfoIcon from '@lucide/svelte/icons/info';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import { isTerminalActivity } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Sheet from '#lib/components/ui/sheet/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import ActivityRow from './ActivityRow.svelte';
	import NoticeCard from './NoticeCard.svelte';
	import NotificationRow from './NotificationRow.svelte';
	import { ago, dayLabel } from './format.js';
	import { markAllRead } from './mark-all-read.js';
		import { inbox, type InboxTab } from './store.svelte.js';

	/**
	 * The notification centre (docs/NOTIFICATIONS.md §8): one panel for everything the dashboard
	 * used to say in scattered toasts, banners, badges and progress cards.
	 *
	 * - **Inbox**: standing notices that need a decision, then notifications by day, then what this
	 *   tab's own actions reported (so a toast that vanished can be read again).
	 * - **Activity**: everything running now (server jobs and browser uploads in one list), then
	 *   what finished recently, with progress, steps, stop and "notify me".
	 */
	// The 1 s clock runs only while the sheet is open (it is mounted on every dashboard page, and
	// nothing reads it while closed). Its value is refreshed on open so the first frame is current.
	let clock = $state(Date.now());
	$effect(() => {
		if (!inbox.open) return;
		clock = Date.now();
		const timer = setInterval(() => (clock = Date.now()), 1000);
		return () => clearInterval(timer);
	});
	const now = {
		get value() {
			return clock;
		}
	};
	const close = () => (inbox.open = false);

	const visible = $derived(inbox.notifications.filter((n) => !n.archivedAt && !n.snoozedUntil));
	const groups = $derived.by(() => {
		const out: { label: string; items: typeof visible }[] = [];
		for (const item of visible) {
			const label = dayLabel(item.updatedAt, now.value);
			const last = out.at(-1);
			if (last && last.label === label) last.items.push(item);
			else out.push({ label, items: [item] });
		}
		return out;
	});
	const running = $derived([
		...inbox.local
			.filter((a) => !isTerminalActivity(a.status))
			.map((a) => ({ local: true as const, activity: a })),
		...inbox.active
			.filter((a) => !isTerminalActivity(a.status))
			.map((a) => ({ local: false as const, activity: a }))
	]);
	const finished = $derived(
		[
			...inbox.local
				.filter((a) => isTerminalActivity(a.status))
				.map((a) => ({ local: true as const, activity: a, at: a.finishedAt ?? a.startedAt })),
			...inbox.recent.map((a) => ({
				local: false as const,
				activity: a,
				at: a.finishedAt ?? a.updatedAt
			}))
		]
			.sort((a, b) => b.at.localeCompare(a.at))
			.slice(0, 25)
	);
	const sessionIcon = {
		success: CircleCheckIcon,
		critical: CircleXIcon,
		warning: TriangleAlertIcon,
		info: InfoIcon
	} as const;
	const sessionTone = {
		success: 'text-success',
		critical: 'text-destructive',
		warning: 'text-warning',
		info: 'text-info'
	} as const;

	const markAll = markAllRead;
</script>

<Sheet.Root bind:open={inbox.open}>
	<Sheet.Content side="right" class="w-full gap-0 p-0 sm:max-w-md" showCloseButton={false}>
		<Tabs.Root
			value={inbox.tab}
			onValueChange={(value) => (inbox.tab = value as InboxTab)}
			class="flex h-full min-h-0 flex-col gap-0"
		>
			<Sheet.Header class="gap-3 border-b px-4 pt-4 pb-3">
				<div class="flex items-center justify-between gap-2">
					<Sheet.Title class="text-base">Notifications</Sheet.Title>
					<div class="flex items-center gap-1">
						{#if inbox.tab === 'inbox' && inbox.unread > 0}
							<Button variant="ghost" size="xs" onclick={markAll}>
								<CheckCheckIcon />
								Mark all read
							</Button>
						{/if}
						<Button
							variant="ghost"
							size="icon-xs"
							href="/settings/notification-preferences"
							onclick={close}
							title="Notification settings"
						>
							<SlidersHorizontalIcon />
							<span class="sr-only">Notification settings</span>
						</Button>
						<Sheet.Close>
							{#snippet child({ props })}
								<Button {...props} variant="ghost" size="icon-xs" title="Close">
									<span aria-hidden="true" class="text-base leading-none">×</span>
									<span class="sr-only">Close</span>
								</Button>
							{/snippet}
						</Sheet.Close>
					</div>
				</div>
				<Sheet.Description class="sr-only"
					>Notifications, standing notices and running work.</Sheet.Description
				>
				<Tabs.List class="w-full">
					<Tabs.Trigger value="inbox" class="flex-1 gap-1.5">
						<InboxIcon class="size-3.5" />
						Inbox
						{#if inbox.badge > 0}
							<span
								class="rounded-full bg-brand px-1.5 py-px text-[10px] leading-none font-semibold text-brand-foreground tabular-nums"
								>{inbox.badge > 99 ? '99+' : inbox.badge}</span
							>
						{/if}
					</Tabs.Trigger>
					<Tabs.Trigger value="activity" class="flex-1 gap-1.5">
						<ActivityIcon class="size-3.5" />
						Activity
						{#if inbox.runningCount > 0}
							<span
								class="rounded-full bg-info/15 px-1.5 py-px text-[10px] leading-none font-semibold text-info tabular-nums"
								>{inbox.runningCount}</span
							>
						{/if}
					</Tabs.Trigger>
				</Tabs.List>
			</Sheet.Header>

			<Tabs.Content value="inbox" class="min-h-0 flex-1 overflow-y-auto">
				<div class="space-y-4 p-2 pb-4">
					{#if inbox.notices.length > 0}
						<section class="space-y-2 px-1 pt-1" aria-label="Needs attention">
							<h3
								class="px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
							>
								Needs attention
							</h3>
							{#each inbox.notices as notice (notice.id)}
								<NoticeCard {notice} onnavigate={close} />
							{/each}
						</section>
					{/if}

					{#each groups as group (group.label)}
						<section aria-label={group.label}>
							<h3
								class="px-3 pt-1 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
							>
								{group.label}
							</h3>
							{#each group.items as notification (notification.id)}
								<NotificationRow {notification} now={now.value} onnavigate={close} />
							{/each}
						</section>
					{/each}

					{#if inbox.session.length > 0}
						<section aria-label="This session">
							<div class="flex items-center justify-between px-3 pt-1 pb-1">
								<h3 class="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
									This session
								</h3>
								<button
									type="button"
									class="text-[11px] text-muted-foreground hover:text-foreground"
									onclick={() => inbox.clearSession()}>Clear</button
								>
							</div>
							<ul class="space-y-0.5">
								{#each inbox.session.slice(0, 20) as entry (entry.id)}
									{@const Icon = sessionIcon[entry.severity]}
									<li
										class="flex items-start gap-2.5 rounded-md px-3 py-1.5 text-xs hover:bg-muted/40"
									>
										<Icon
											class="mt-0.5 size-3.5 shrink-0 {sessionTone[entry.severity]}"
											aria-hidden="true"
										/>
										<div class="min-w-0 flex-1">
											{#if entry.href}
												<!-- eslint-disable svelte/no-navigation-without-resolve -- the in-app link a toast recorded -->
												<a href={entry.href} class="line-clamp-2 hover:underline" onclick={close}
													>{entry.title}</a
												>
												<!-- eslint-enable svelte/no-navigation-without-resolve -->
											{:else}
												<p class="line-clamp-2">{entry.title}</p>
											{/if}
											{#if entry.body}<p class="line-clamp-2 text-muted-foreground">
													{entry.body}
												</p>{/if}
										</div>
										<span class="shrink-0 text-[11px] text-muted-foreground"
											>{ago(entry.at, now.value)}</span
										>
									</li>
								{/each}
							</ul>
						</section>
					{/if}

					{#if inbox.notices.length === 0 && visible.length === 0 && inbox.session.length === 0}
						<div class="flex flex-col items-center gap-2 px-6 py-16 text-center">
							<span class="flex size-10 items-center justify-center rounded-full bg-muted"
								><BellOffIcon class="size-4 text-muted-foreground" /></span
							>
							<p class="text-sm font-medium">You're all caught up</p>
							<p class="text-xs text-muted-foreground">
								Failed deploys, finished jobs you follow, updates and anything that needs a decision
								land here.
							</p>
						</div>
					{/if}
				</div>
			</Tabs.Content>

			<Tabs.Content value="activity" class="min-h-0 flex-1 overflow-y-auto">
				<div class="space-y-4 p-2 pb-4">
					<section aria-label="Running">
						<h3
							class="px-3 pt-1 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
						>
							Running now
						</h3>
						{#each running as item (item.activity.id)}
							<ActivityRow
								activity={item.activity}
								local={item.local}
								now={now.value}
								onnavigate={close}
							/>
						{:else}
							<p class="px-3 py-3 text-xs text-muted-foreground">
								Nothing is running. Deploys, backups, updates, mass actions and uploads show up here
								while they work.
							</p>
						{/each}
					</section>
					{#if finished.length > 0}
						<section aria-label="Recently finished">
							<div class="flex items-center justify-between px-3 pt-1 pb-1">
								<h3 class="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
									Recently finished
								</h3>
								{#if inbox.local.some((a) => isTerminalActivity(a.status))}
									<button
										type="button"
										class="text-[11px] text-muted-foreground hover:text-foreground"
										onclick={() => inbox.clearLocal()}>Clear uploads</button
									>
								{/if}
							</div>
							{#each finished as item (item.activity.id)}
								<ActivityRow
									activity={item.activity}
									local={item.local}
									now={now.value}
									onnavigate={close}
								/>
							{/each}
						</section>
					{/if}
				</div>
			</Tabs.Content>

			<div class="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs">
				<!-- eslint-disable svelte/no-navigation-without-resolve -- static app routes -->
				<a
					href={inbox.tab === 'activity' ? '/activity' : '/notifications'}
					class="font-medium text-brand hover:underline"
					onclick={close}
				>
					{inbox.tab === 'activity' ? 'All activity' : 'All notifications'}
				</a>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
				<span
					class="flex items-center gap-1.5 text-muted-foreground"
					title={inbox.state === 'live'
						? 'Updates arrive as they happen'
						: 'Checking every 20 seconds'}
				>
					<span
						class="size-1.5 rounded-full {inbox.state === 'live'
							? 'bg-success'
							: inbox.state === 'polling'
								? 'bg-warning'
								: 'bg-muted-foreground/50'}"
						aria-hidden="true"
					></span>
					{inbox.state === 'live'
						? 'Live'
						: inbox.state === 'polling'
							? 'Polling'
							: inbox.state === 'connecting'
								? 'Connecting'
								: 'Offline'}
				</span>
			</div>
		</Tabs.Root>
	</Sheet.Content>
</Sheet.Root>
