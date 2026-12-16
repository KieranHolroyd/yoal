<script lang="ts">
	/**
	 * A shared dashboard snapshot (D433): the panels as they were when the link was made, laid out
	 * on the dashboard's grid. Read-only, no account, no live queries.
	 */
	import { DASHBOARD_ROW_HEIGHT } from '@yoal/contracts';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import LogBody from '#lib/logs/LogBody.svelte';
	import { SEVERITY_TONES, serviceLabel } from '#lib/logs/record.js';
	import { formatClock } from '#lib/logs/time.js';
	import { readingOrder } from '../../../(dashboard)/dashboards/_lib/grid.js';
	import { columnUnits } from '../../../(dashboard)/dashboards/_lib/panel.js';
	import PanelViz from '../../../(dashboard)/dashboards/_lib/viz/PanelViz.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const snapshot = $derived(data.snapshot);
	const range = $derived({
		from: Date.parse(snapshot.range.from),
		to: Date.parse(snapshot.range.to)
	});
	const panels = $derived(
		readingOrder(snapshot.panels.map((item) => ({ ...item, gridPos: item.panel.gridPos })))
	);
	const when = (iso: string) =>
		new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
</script>

<svelte:head>
	<title>{snapshot.title} · snapshot</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="mx-auto max-w-[1600px] space-y-4 p-4 sm:p-6">
	<header class="space-y-1">
		<h1 class="text-2xl font-semibold tracking-tight">{snapshot.title}</h1>
		<p class="text-xs text-muted-foreground">
			Snapshot of {when(snapshot.range.from)} – {when(snapshot.range.to)}, taken {when(
				snapshot.createdAt
			)}. The data is frozen; the link expires {when(snapshot.expiresAt)}.
		</p>
	</header>

	<div
		class="flex flex-col gap-2 md:grid md:grid-cols-24"
		style:grid-auto-rows="{DASHBOARD_ROW_HEIGHT}px"
	>
		{#each panels as item (item.panel.id)}
			{@const pos = item.panel.gridPos}
			<section
				class="flex min-h-0 flex-col overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs md:[grid-column:var(--col)] md:[grid-row:var(--row)]"
				style:--col="{pos.x + 1} / span {pos.w}"
				style:--row="{pos.y + 1} / span {pos.h}"
				style:min-height="{pos.h * DASHBOARD_ROW_HEIGHT}px"
				aria-label={item.panel.title || 'Panel'}
			>
				<header class="flex h-8 shrink-0 items-center px-2">
					<h2 class="min-w-0 truncate text-sm font-medium">{item.panel.title}</h2>
				</header>
				<div class="relative min-h-0 flex-1 px-2 pb-2">
					{#if item.error}
						<div
							class="flex size-full flex-col items-center justify-center gap-1.5 px-3 text-center"
							role="alert"
						>
							<CircleAlertIcon class="size-4 text-destructive" />
							<p class="max-w-md text-xs break-words text-destructive">{item.error}</p>
						</div>
					{:else if item.panel.viz === 'text'}
						<PanelViz panel={item.panel} range={null} text={item.text ?? ''} />
					{:else if item.records}
						<ol
							class="size-full overflow-auto font-mono text-[11px] leading-5"
							aria-label="Log lines"
						>
							{#each item.records as record (record.id)}
								{@const tone = SEVERITY_TONES[record.severity]}
								<li class="flex gap-2 border-b border-border/40 px-1 last:border-0 {tone.text}">
									<span
										class="shrink-0 text-muted-foreground"
										title={new Date(record.ts).toISOString()}>{formatClock(record.ts, 'utc')}</span
									>
									<span class="w-8 shrink-0 rounded px-0.5 text-center {tone.chip}"
										>{tone.short}</span
									>
									<span class="w-20 shrink-0 truncate text-muted-foreground"
										>{serviceLabel(record)}</span
									>
									<LogBody
										body={record.body}
										ansi={record.ansi}
										wrap={false}
										class="min-w-0 flex-1 truncate"
									/>
								</li>
							{:else}
								<li class="grid h-full place-items-center py-6 text-sm text-muted-foreground">
									No lines in this range
								</li>
							{/each}
						</ol>
					{:else if !item.result || item.result.rows.length === 0}
						<p class="grid size-full place-items-center text-sm text-muted-foreground">No data</p>
					{:else}
						<PanelViz
							panel={item.panel}
							result={item.result}
							names={snapshot.names}
							{range}
							columnUnits={columnUnits(item.panel.query, undefined)}
						/>
					{/if}
				</div>
			</section>
		{/each}
	</div>
</main>
