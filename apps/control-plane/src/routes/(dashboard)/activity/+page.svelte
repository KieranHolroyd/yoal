<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import ActivityIcon from '@lucide/svelte/icons/activity';
	import { activitySources, isTerminalActivity, type ActivityView } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import ActivityRow from '#lib/inbox/ActivityRow.svelte';
	import { sourceInfo } from '#lib/inbox/format.js';
	import { useNow } from '#lib/inbox/now.svelte.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import PageTabs from '../_lib/PageTabs.svelte';
	import { activityTabs } from './_tabs.js';
	import type { PageProps } from './$types';

	/**
	 * Every job you can see (docs/NOTIFICATIONS.md §2.6). The server renders the page; the inbox
	 * stream then keeps each row live and adds jobs that start while you look.
	 */
	let { data }: PageProps = $props();
	const now = useNow(1000);
	// Finished rows only show "Finished x ago", which changes at minute granularity, so they get a
	// slow clock; only running rows (elapsed timers and ETAs) take the 1 s tick.
	const coarseNow = useNow(15_000);
	const tabs = $derived(activityTabs(data.permissions));

	const matches = (activity: ActivityView): boolean => {
		const { status, source, mine, project } = data.filters;
		if (source && activity.source !== source) return false;
		if (project && (activity.subject?.kind !== 'project' || activity.subject.id !== project))
			return false;
		if (mine && activity.actor.id !== page.data.user?.id) return false;
		if (status === 'active') return !isTerminalActivity(activity.status);
		if (status === 'finished') return isTerminalActivity(activity.status);
		if (status === 'failed') return activity.status === 'failed' || activity.status === 'partial';
		return true;
	};

	const rows = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local to one derivation
		const seen = new Set<string>();
		const out: ActivityView[] = [];
		// New jobs from the stream first (only on the first page), then the server's list kept live.
		if (!data.filters.before)
			for (const activity of inbox.active)
				if (
					!seen.has(activity.id) &&
					matches(activity) &&
					!data.activities.some((a) => a.id === activity.id)
				) {
					seen.add(activity.id);
					out.push(activity);
				}
		for (const row of data.activities) {
			if (seen.has(row.id)) continue;
			seen.add(row.id);
			out.push(inbox.activity(row.id) ?? row);
		}
		return out;
	});

	function setFilter(key: string, value: string | null) {
		const url = new URL(page.url.href);
		if (value === null || value === '' || value === 'all') url.searchParams.delete(key);
		else url.searchParams.set(key, value);
		if (key !== 'before') url.searchParams.delete('before');
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- this page with new query parameters
		void goto(`${url.pathname}${url.search}`, { reset: false });
	}
</script>

<svelte:head>
	<title>Activity · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<div>
		<PageHeader
			eyebrow="Monitoring"
			title="Activity"
			description="Everything Yoal is doing or did for you: deploys, backups, updates, mass actions and workflows. Follow a job to hear when it ends. Finished jobs are kept for {data.historyDays} days."
			target="activity.header"
			bordered={tabs.length < 2}
		/>
		<PageTabs label="Activity" {tabs} />
	</div>

	<div class="flex flex-wrap items-center gap-3">
		<ToggleGroup.Root
			type="single"
			variant="outline"
			size="sm"
			value={data.filters.status}
			onValueChange={(value) => value && setFilter('status', value)}
			aria-label="Status"
		>
			<ToggleGroup.Item value="all">All</ToggleGroup.Item>
			<ToggleGroup.Item value="active">Running</ToggleGroup.Item>
			<ToggleGroup.Item value="finished">Finished</ToggleGroup.Item>
			<ToggleGroup.Item value="failed">Failed</ToggleGroup.Item>
		</ToggleGroup.Root>
		<NativeSelect.Root
			class="h-8 w-44 text-sm"
			value={data.filters.source ?? ''}
			onchange={(event) => setFilter('source', (event.currentTarget as HTMLSelectElement).value)}
			aria-label="Kind"
		>
			<NativeSelect.Option value="">Every kind</NativeSelect.Option>
			{#each activitySources as source (source)}
				<NativeSelect.Option value={source}>{sourceInfo[source].label}</NativeSelect.Option>
			{/each}
		</NativeSelect.Root>
		{#if data.projects.length > 0}
			<NativeSelect.Root
				class="h-8 w-44 text-sm"
				value={data.filters.project ?? ''}
				onchange={(event) => setFilter('project', (event.currentTarget as HTMLSelectElement).value)}
				aria-label="Project"
			>
				<NativeSelect.Option value="">Every project</NativeSelect.Option>
				{#each data.projects as project (project.id)}
					<NativeSelect.Option value={project.id}>{project.name}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
		{/if}
		<label class="flex items-center gap-2 text-sm text-muted-foreground">
			<input
				type="checkbox"
				class="size-3.5 accent-[var(--color-brand)]"
				checked={data.filters.mine}
				onchange={(event) => setFilter('mine', event.currentTarget.checked ? '1' : null)}
			/>
			Started by me
		</label>
		{#if inbox.runningCount > 0}
			<span class="ml-auto text-xs text-muted-foreground">{inbox.runningCount} running now</span>
		{/if}
	</div>

	{#if rows.length === 0}
		<EmptyState
			icon={ActivityIcon}
			title={data.filters.status === 'active' ? 'Nothing is running' : 'No activity yet'}
			description="Deploys, backups, updates, mass actions and workflows appear here as soon as they start."
		/>
	{:else}
		<div class="divide-y rounded-xl border bg-card">
			{#each rows as activity (activity.id)}
				<div class="px-1 py-1">
					<ActivityRow {activity} now={isTerminalActivity(activity.status) ? coarseNow.value : now.value} />
				</div>
			{/each}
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
