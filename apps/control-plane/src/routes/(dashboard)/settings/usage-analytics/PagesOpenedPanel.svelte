<script lang="ts">
	import MousePointerClickIcon from '@lucide/svelte/icons/mouse-pointer-click';
	import type { PageOpeningsView } from '@yoal/contracts';
	import { runAction } from '#lib/actions.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import type { LayoutData } from '../../$types';
	import Panel from '../../_lib/Panel.svelte';
	import { formatDate, plural } from '../../_lib/format.js';
	import { mainNavItemVisible } from '../../_lib/nav/main-nav.js';
	import { countedLabel, menuPages } from '../../_lib/nav/page-openings.js';
	import { areaSections } from '../_lib/subnav.js';

	/** Which dashboard pages people open on this install, and which menu entries nobody does (D527). */
	let { view, viewer }: { view: PageOpeningsView; viewer: LayoutData } = $props();

	let saving = $state(false);
	/** Rows shown before "Show all": the long tail is rarely what somebody came for. */
	const SHORT = 12;
	let all = $state(false);

	const most = $derived(Math.max(1, ...view.pages.map((row) => row.opens)));
	const rows = $derived(all ? view.pages : view.pages.slice(0, SHORT));

	/** Menu entries this install offers the viewer (a feature that is off is not "unused"). */
	const unopened = $derived.by(() => {
		const opened = new Set<string>(view.pages.map((row) => row.page));
		const sections = new Set(
			[...areaSections('settings', viewer), ...areaSections('platform', viewer)].map(
				(section) => section.id
			)
		);
		return menuPages().filter(
			(page) =>
				!opened.has(page.key) &&
				(page.item ? mainNavItemVisible(page.item, viewer) : sections.has(page.section!.id))
		);
	});

	async function setCounting(counting: boolean) {
		saving = true;
		await runAction('?/counting', { counting: counting ? 'true' : '' });
		saving = false;
	}

	function clear() {
		askConfirm({
			title: 'Clear the page counts?',
			description:
				'Every count on this install is deleted and starts again from zero. Counts already sent in a report are not recalled.',
			confirmLabel: 'Clear counts',
			tone: 'danger',
			action: '?/clearPages'
		});
	}
</script>

<Panel
	title="Pages opened"
	description="How often each dashboard page was opened on this install in the last {view.windowDays} days. One total per page and day: not who, which project or when."
	icon={MousePointerClickIcon}
>
	{#snippet actions()}
		{#if view.pages.length > 0}
			<Button variant="outline" size="sm" onclick={clear}>Clear counts</Button>
		{/if}
	{/snippet}

	<div class="space-y-6">
		<Field.Field orientation="horizontal" class="gap-2">
			<Switch
				id="count-pages"
				disabled={saving}
				bind:checked={() => view.counting, (next) => void setCounting(next)}
			/>
			<Field.Content>
				<Field.Label for="count-pages" class="font-normal">Count page openings</Field.Label>
				<Field.Description>
					Off unless you turn it on here or share page openings in the report above. Counts are kept
					on this install for {view.windowDays} days and leave it only in that report. Turned off, nothing
					new is counted and nothing about pages is sent.
				</Field.Description>
			</Field.Content>
		</Field.Field>

		{#if view.pages.length === 0}
			<p class="text-sm text-muted-foreground">
				{view.counting
					? 'Nothing counted yet. Open a few pages and come back.'
					: 'Nothing counted. Turn counting on to see which pages are used.'}
			</p>
		{:else}
			<div>
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head>Page</Table.Head>
							<Table.Head class="w-28 text-right">Days opened</Table.Head>
							<Table.Head class="w-24 text-right">Opens</Table.Head>
							<Table.Head class="hidden w-1/3 sm:table-cell"
								><span class="sr-only">Share</span></Table.Head
							>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each rows as row (row.page)}
							{@const name = countedLabel(row.page)}
							<Table.Row>
								<Table.Cell>
									{name.label}
									{#if name.context}
										<span class="text-xs text-muted-foreground">· {name.context}</span>
									{/if}
								</Table.Cell>
								<Table.Cell class="text-right tabular-nums">{row.days}</Table.Cell>
								<Table.Cell class="text-right tabular-nums"
									>{row.opens.toLocaleString('en-GB')}</Table.Cell
								>
								<Table.Cell class="hidden sm:table-cell" aria-hidden="true">
									<div class="h-1.5 rounded-full bg-muted">
										<div
											class="h-full min-w-1 rounded-full bg-primary"
											style:width="{(row.opens / most) * 100}%"
										></div>
									</div>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
				<div class="mt-2 flex flex-wrap items-center justify-between gap-2">
					<p class="text-xs text-muted-foreground">
						{view.pages.length}
						{plural(view.pages.length, 'page')} opened{view.since
							? ` since ${formatDate(view.since)}`
							: ''}. Moving between a page’s own tabs and reloading are not counted.
					</p>
					{#if view.pages.length > SHORT}
						<Button variant="ghost" size="sm" onclick={() => (all = !all)}>
							{all ? 'Show fewer' : `Show all ${view.pages.length}`}
						</Button>
					{/if}
				</div>
			</div>

			<div>
				<h3 class="text-sm font-medium">Menu entries nobody opened</h3>
				{#if unopened.length === 0}
					<p class="mt-1 text-sm text-muted-foreground">
						Every menu entry was opened at least once.
					</p>
				{:else}
					<p class="mt-1 text-xs text-muted-foreground">
						{unopened.length}
						{plural(unopened.length, 'entry', 'entries')} you can see in the menus.
					</p>
					<ul class="mt-3 grid gap-x-8 gap-y-1.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
						{#each unopened as page (page.key)}
							<li class="min-w-0 truncate">
								{page.label}
								{#if page.context}
									<span class="text-xs text-muted-foreground">· {page.context}</span>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
			</div>
		{/if}
	</div>
</Panel>
