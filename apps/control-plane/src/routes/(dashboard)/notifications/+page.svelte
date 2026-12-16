<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import { page } from '$app/state';
	import ArchiveIcon from '@lucide/svelte/icons/archive';
	import ArchiveRestoreIcon from '@lucide/svelte/icons/archive-restore';
	import BellOffIcon from '@lucide/svelte/icons/bell-off';
	import CheckCheckIcon from '@lucide/svelte/icons/check-check';
	import MailIcon from '@lucide/svelte/icons/mail';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import {
		notificationSeverities,
		notificationTopics,
		type NotificationView
	} from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import NoticeCard from '#lib/inbox/NoticeCard.svelte';
	import NotificationRow from '#lib/inbox/NotificationRow.svelte';
	import { dayLabel } from '#lib/inbox/format.js';
	import { useNow } from '#lib/inbox/now.svelte.js';
	import { markAllRead } from '#lib/inbox/mark-all-read.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { toast } from '#lib/inbox/toast.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import type { PageProps } from './$types';

	/**
	 * Every notification you have had (docs/NOTIFICATIONS.md §3.6): filter, select, and read,
	 * archive or snooze in bulk. Standing notices sit on top because they are not history.
	 */
	let { data }: PageProps = $props();
	const now = useNow(30_000);

	/** Rows from the server, overlaid with receipts the stream applied since (read, archived). */
	const rows = $derived.by(() => {
		const live = new Map(inbox.notifications.map((n) => [n.id, n]));
		const merged: NotificationView[] = data.notifications.map((n) => live.get(n.id) ?? n);
		// New arrivals on the first page of the inbox view.
		if (
			!data.filters.before &&
			(data.filters.filter === 'inbox' ||
				data.filters.filter === 'unread' ||
				data.filters.filter === 'all')
		)
			for (const n of inbox.notifications)
				if (
					!data.notifications.some((row) => row.id === n.id) &&
					Date.parse(n.updatedAt) > Date.parse(data.notifications[0]?.updatedAt ?? '1970-01-01')
				)
					merged.unshift(n);
		return merged.filter((n) => {
			if (data.filters.topic && n.topic !== data.filters.topic) return false;
			if (data.filters.severity && n.severity !== data.filters.severity) return false;
			if (data.filters.filter === 'inbox') return !n.archivedAt && !n.snoozedUntil;
			if (data.filters.filter === 'unread') return !n.readAt && !n.archivedAt;
			if (data.filters.filter === 'archived') return Boolean(n.archivedAt);
			return true;
		});
	});
	const groups = $derived.by(() => {
		const out: { label: string; items: NotificationView[] }[] = [];
		for (const item of rows) {
			const label = dayLabel(item.updatedAt, now.value);
			const last = out.at(-1);
			if (last && last.label === label) last.items.push(item);
			else out.push({ label, items: [item] });
		}
		return out;
	});

	const selected = new SvelteSet<string>();
	const selectedIds = $derived([...selected].filter((id) => rows.some((n) => n.id === id)));
	const allSelected = $derived(rows.length > 0 && selectedIds.length === rows.length);

	function toggle(id: string, on: boolean) {
		if (on) selected.add(id);
		else selected.delete(id);
	}

	function selectAll(on: boolean) {
		selected.clear();
		if (on) for (const n of rows) selected.add(n.id);
	}

	async function bulk(
		state: 'read' | 'unread' | 'archive' | 'unarchive',
		ids: string[] | 'all' = selectedIds
	) {
		try {
			await inbox.mark(ids, state);
			selected.clear();
			if (state === 'archive' || state === 'unarchive') await invalidateAll();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not change them.', {
				record: false
			});
		}
	}

	async function snooze(hours: number) {
		try {
			await inbox.snooze(selectedIds, new Date(Date.now() + hours * 3_600_000));
			selected.clear();
			await invalidateAll();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not snooze them.', {
				record: false
			});
		}
	}

	function setFilter(key: string, value: string | null) {
		const url = new URL(page.url.href);
		if (value === null || value === '' || (key === 'filter' && value === 'inbox'))
			url.searchParams.delete(key);
		else url.searchParams.set(key, value);
		if (key !== 'before') url.searchParams.delete('before');
		selected.clear();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- this page with new query parameters
		void goto(`${url.pathname}${url.search}`, { reset: false });
	}
</script>

<svelte:head>
	<title>Notifications · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		title="Notifications"
		description="What happened while you were away: failed deploys and backups, jobs you follow, updates, access requests. Choose what reaches you, and how, in preferences."
		target="notifications.header"
	>
		<Button
			variant="outline"
			size="sm"
			onclick={() => void markAllRead()}
			disabled={inbox.unread === 0}
		>
			<CheckCheckIcon />
			Mark all read
		</Button>
		<Button variant="outline" size="sm" href="/settings/notification-preferences">
			<SlidersHorizontalIcon />
			Preferences
		</Button>
	</PageHeader>

	{#if inbox.notices.length > 0 && data.filters.filter === 'inbox'}
		<section class="space-y-2" aria-label="Needs attention">
			<h2 class="text-sm font-medium">Needs attention</h2>
			{#each inbox.notices as notice (notice.id)}
				<NoticeCard {notice} />
			{/each}
		</section>
	{/if}

	<div class="flex flex-wrap items-center gap-3">
		<ToggleGroup.Root
			type="single"
			variant="outline"
			size="sm"
			value={data.filters.filter}
			onValueChange={(value) => value && setFilter('filter', value)}
			aria-label="Show"
		>
			<ToggleGroup.Item value="inbox">Inbox</ToggleGroup.Item>
			<ToggleGroup.Item value="unread"
				>Unread{#if inbox.unread > 0}<span class="ml-1 text-muted-foreground tabular-nums"
						>{inbox.unread}</span
					>{/if}</ToggleGroup.Item
			>
			<ToggleGroup.Item value="archived">Archived</ToggleGroup.Item>
			<ToggleGroup.Item value="all">All</ToggleGroup.Item>
		</ToggleGroup.Root>
		<NativeSelect.Root
			class="h-8 w-52 text-sm"
			value={data.filters.topic ?? ''}
			onchange={(event) => setFilter('topic', (event.currentTarget as HTMLSelectElement).value)}
			aria-label="Topic"
		>
			<NativeSelect.Option value="">Every topic</NativeSelect.Option>
			{#each notificationTopics as topic (topic.id)}
				<NativeSelect.Option value={topic.id}>{topic.label}</NativeSelect.Option>
			{/each}
		</NativeSelect.Root>
		<NativeSelect.Root
			class="h-8 w-36 text-sm"
			value={data.filters.severity ?? ''}
			onchange={(event) => setFilter('severity', (event.currentTarget as HTMLSelectElement).value)}
			aria-label="Severity"
		>
			<NativeSelect.Option value="">Any severity</NativeSelect.Option>
			{#each notificationSeverities as severity (severity)}
				<NativeSelect.Option value={severity}
					>{severity.charAt(0).toUpperCase() + severity.slice(1)}</NativeSelect.Option
				>
			{/each}
		</NativeSelect.Root>
	</div>

	{#if rows.length === 0}
		<EmptyState
			icon={BellOffIcon}
			title={data.filters.filter === 'archived' ? 'Nothing archived' : 'You’re all caught up'}
			description="Failed deploys and backups, finished jobs you follow, updates and anything that needs a decision land here."
		/>
	{:else}
		<div class="rounded-xl border bg-card">
			<div class="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-sm">
				<label class="flex items-center gap-2 text-muted-foreground">
					<input
						type="checkbox"
						class="size-3.5 accent-[var(--color-brand)]"
						checked={allSelected}
						indeterminate={selectedIds.length > 0 && !allSelected}
						onchange={(event) => selectAll(event.currentTarget.checked)}
					/>
					{selectedIds.length > 0 ? `${selectedIds.length} selected` : 'Select all'}
				</label>
				{#if selectedIds.length > 0}
					<div class="ml-auto flex flex-wrap items-center gap-1">
						<Button variant="ghost" size="xs" onclick={() => bulk('read')}
							><CheckCheckIcon />Read</Button
						>
						<Button variant="ghost" size="xs" onclick={() => bulk('unread')}
							><MailIcon />Unread</Button
						>
						<Button variant="ghost" size="xs" onclick={() => snooze(4)}>Snooze 4 h</Button>
						<Button variant="ghost" size="xs" onclick={() => snooze(24)}>Snooze a day</Button>
						{#if data.filters.filter === 'archived'}
							<Button variant="ghost" size="xs" onclick={() => bulk('unarchive')}
								><ArchiveRestoreIcon />Move to inbox</Button
							>
						{:else}
							<Button variant="ghost" size="xs" onclick={() => bulk('archive')}
								><ArchiveIcon />Archive</Button
							>
						{/if}
					</div>
				{/if}
			</div>
			<div class="p-1.5">
				{#each groups as group (group.label)}
					<section aria-label={group.label}>
						<h3
							class="px-3 pt-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
						>
							{group.label}
						</h3>
						{#each group.items as notification (notification.id)}
							<NotificationRow
								{notification}
								now={now.value}
								selectable
								selected={selected.has(notification.id)}
								onselect={(on) => toggle(notification.id, on)}
							/>
						{/each}
					</section>
				{/each}
			</div>
		</div>
		{#if data.next}
			<div class="flex justify-center">
				<Button variant="outline" size="sm" onclick={() => setFilter('before', data.next)}
					>Older</Button
				>
			</div>
		{/if}
	{/if}
</div>
