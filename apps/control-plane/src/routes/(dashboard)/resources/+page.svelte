<script lang="ts">
	/* Range and node links come from the server load with the other query parameters kept. */
	/* eslint svelte/no-navigation-without-resolve: ['error', { ignoreLinks: true }] */
	import { invalidate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import type { NodeResourceSeries, ResourcePoint } from '@yoal/core';
	import ActivityIcon from '@lucide/svelte/icons/activity';
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import GaugeIcon from '@lucide/svelte/icons/gauge';
	import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
	import HistoryIcon from '@lucide/svelte/icons/history';
	import MemoryStickIcon from '@lucide/svelte/icons/memory-stick';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { utcTimeFormat } from '#lib/charts.js';
	import MetricChart from '#lib/components/yoal/MetricChart.svelte';
	import StatusDot from '#lib/components/yoal/StatusDot.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import Sparkline from '../dashboards/_lib/viz/Sparkline.svelte';
	import EmptyState from '../_lib/EmptyState.svelte';
	import InfraTabs from '../_lib/InfraTabs.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import { formatBytes, formatDuration, plural } from '../_lib/format.js';
	import {
		bucketsOf,
		dense,
		percentOf,
		summariseRange,
		type RangeSummary
	} from '../_lib/resources/history.js';
	import { liveResourceStats } from '../_lib/resources/live-stats.js';
	import RangePicker from '../_lib/service/RangePicker.svelte';
	import StatStrip from '../_lib/service/StatStrip.svelte';
	import type { Stat } from '../_lib/service/sections.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const view = $derived(data.denied ? null : data);
	const history = $derived(view?.history ?? null);

	// --- live refresh -------------------------------------------------------------------------

	/*
	 * Minute ranges move while you watch: reload the history every 30 s while the tab is visible.
	 * Hourly ranges change too slowly to be worth it.
	 */
	const REFRESH_MS = 30_000;
	const live = $derived(view?.range.interval === '1m');
	$effect(() => {
		if (!live) return;
		const timer = setInterval(() => {
			if (!document.hidden) void invalidate('yoal:resources');
		}, REFRESH_MS);
		return () => clearInterval(timer);
	});

	// --- series -------------------------------------------------------------------------------

	const buckets = $derived(history ? bucketsOf(history) : []);
	const windowFrom = $derived(buckets[0]?.start ?? 0);
	const windowTo = $derived(buckets[buckets.length - 1]?.end ?? 0);
	const interval = $derived(view?.range.interval ?? '1m');
	const timeFormat = $derived(utcTimeFormat(interval));
	const when = (at: number) => `${timeFormat.format(new Date(at))} UTC`;

	/** Nodes with at least one point in range; the rest add nothing to a chart. */
	const reporting = $derived((history?.nodes ?? []).filter((node) => node.points.length > 0));
	/** Several nodes: compare them as percentages. One node: absolute values with peaks. */
	const compare = $derived(!view?.node && reporting.length > 1);
	const single = $derived<NodeResourceSeries | null>(
		compare ? null : (reporting[0] ?? history?.nodes[0] ?? null)
	);
	const points = $derived<readonly ResourcePoint[]>(
		compare ? (history?.fleet ?? []) : (single?.points ?? [])
	);
	const hasHistory = $derived(points.length > 0);
	const cpusOf = (node: NodeResourceSeries | null) => node?.cpus ?? null;
	const fleetCpus = $derived(
		reporting.length > 0 && reporting.every((node) => node.cpus !== null)
			? reporting.reduce((sum, node) => sum + node.cpus!, 0)
			: null
	);

	const PALETTE = [
		'var(--color-chart-2)',
		'var(--color-chart-3)',
		'var(--color-chart-4)',
		'var(--color-chart-5)'
	];
	const colorAt = (index: number) => PALETTE[index % PALETTE.length]!;

	const percent = (value: number) => `${value.toFixed(value < 10 ? 1 : 0)}%`;
	const bytes = (value: number) => formatBytes(value);
	const ratio = (value: number) => value.toFixed(2);

	/** Compare mode: the fleet line first, filled, then one line per node. */
	function perNode(
		fleetPick: (point: ResourcePoint) => number | null,
		nodePick: (point: ResourcePoint, node: NodeResourceSeries) => number | null
	) {
		return [
			{
				label: 'Fleet',
				color: 'var(--color-chart-1)',
				fill: true,
				values: dense(history?.fleet ?? [], buckets, fleetPick)
			},
			...reporting.map((node, index) => ({
				label: node.name,
				color: colorAt(index),
				values: dense(node.points, buckets, (point) => nodePick(point, node))
			}))
		];
	}

	const cpuSeries = $derived(
		compare
			? perNode(
					(point) => point.cpuPercent,
					(point) => point.cpuPercent
				)
			: [
					{
						label: 'Average',
						color: 'var(--color-chart-1)',
						fill: true,
						values: dense(points, buckets, (point) => point.cpuPercent)
					},
					{
						label: 'Peak',
						color: 'var(--color-chart-4)',
						values: dense(points, buckets, (point) => point.cpuMaxPercent)
					}
				]
	);

	const memoryTotal = $derived(points[points.length - 1]?.memoryTotalBytes ?? null);
	const memorySeries = $derived(
		compare
			? perNode(
					(point) => percentOf(point.memoryUsedBytes, point.memoryTotalBytes),
					(point) => percentOf(point.memoryUsedBytes, point.memoryTotalBytes)
				)
			: [
					{
						label: 'Average',
						color: 'var(--color-chart-2)',
						fill: true,
						values: dense(points, buckets, (point) => point.memoryUsedBytes)
					},
					{
						label: 'Peak',
						color: 'var(--color-chart-4)',
						values: dense(points, buckets, (point) => point.memoryMaxBytes)
					}
				]
	);

	const singleCpus = $derived(cpusOf(single));
	const loadSeries = $derived(
		compare
			? perNode(
					(point) => (fleetCpus ? point.load1 / fleetCpus : null),
					(point, node) => (node.cpus ? point.load1 / node.cpus : null)
				)
			: [
					{
						label: 'Average',
						color: 'var(--color-chart-3)',
						fill: true,
						values: dense(points, buckets, (point) => point.load1)
					},
					{
						label: 'Peak',
						color: 'var(--color-chart-4)',
						values: dense(points, buckets, (point) => point.load1Max)
					}
				]
	);

	const diskTotal = $derived(points[points.length - 1]?.diskTotalBytes ?? null);
	const diskSeries = $derived(
		compare
			? perNode(
					(point) => percentOf(point.diskUsedBytes, point.diskTotalBytes),
					(point) => percentOf(point.diskUsedBytes, point.diskTotalBytes)
				)
			: [
					{
						label: 'Used',
						color: 'var(--color-chart-5)',
						fill: true,
						values: dense(points, buckets, (point) => point.diskUsedBytes)
					}
				]
	);

	// --- summaries ----------------------------------------------------------------------------

	const summary = $derived<RangeSummary | null>(hasHistory ? summariseRange(points) : null);
	const nodeSummaries = $derived(
		new Map(reporting.map((node) => [node.nodeId, summariseRange(node.points)]))
	);

	function forecastText(s: RangeSummary): string {
		const forecast = s.forecast;
		if (!forecast) return 'Too little history to project';
		const perDay = Math.abs(forecast.bytesPerDay);
		if (perDay < 1024 * 1024) return 'Steady over this range';
		if (forecast.bytesPerDay < 0) return `Shrinking ${formatBytes(perDay)} a day`;
		if (forecast.daysToFull === null) return `Growing ${formatBytes(perDay)} a day`;
		return `${formatBytes(perDay)} a day · full in ${forecast.daysToFull < 1 ? 'under a day' : `~${Math.round(forecast.daysToFull)} ${plural(Math.round(forecast.daysToFull), 'day')}`}`;
	}

	const rangeStats = $derived.by((): Stat[] => {
		const s = summary;
		if (!s) return [];
		const memoryPct = percentOf(s.memoryAvgBytes, s.memoryTotalBytes);
		const cpus = compare ? fleetCpus : singleCpus;
		const diskGrowth =
			s.diskFirstBytes !== null && s.diskLastBytes !== null
				? s.diskLastBytes - s.diskFirstBytes
				: null;
		return [
			{
				label: 'Average CPU',
				value: s.cpuAvg === null ? '—' : percent(s.cpuAvg),
				icon: CpuIcon,
				meter: s.cpuAvg,
				caption: s.cpuPeak
					? `${compare ? 'busiest node peaked' : 'peaked'} at ${percent(s.cpuPeak.value)} · ${when(s.cpuPeak.at)}`
					: undefined
			},
			{
				label: 'Average memory',
				value: formatBytes(s.memoryAvgBytes),
				unit: s.memoryTotalBytes ? `/ ${formatBytes(s.memoryTotalBytes)}` : undefined,
				icon: MemoryStickIcon,
				meter: memoryPct,
				caption: s.memoryPeak
					? `peaked at ${formatBytes(s.memoryPeak.value)} · ${when(s.memoryPeak.at)}`
					: undefined
			},
			{
				label: 'Average load',
				value: s.loadAvg === null ? '—' : ratio(s.loadAvg),
				unit: cpus ? `/ ${cpus} ${plural(cpus, 'CPU')}` : undefined,
				icon: GaugeIcon,
				meter: s.loadAvg !== null && cpus ? (s.loadAvg / cpus) * 100 : null,
				caption: s.loadPeak
					? `peaked at ${ratio(s.loadPeak.value)} · ${when(s.loadPeak.at)}`
					: undefined
			},
			{
				label: 'Disk change',
				value:
					diskGrowth === null
						? '—'
						: `${diskGrowth >= 0 ? '+' : '−'}${formatBytes(Math.abs(diskGrowth))}`,
				icon: HardDriveIcon,
				meter: percentOf(s.diskLastBytes, s.diskTotalBytes),
				caption: forecastText(s)
			}
		];
	});

	const liveStats = $derived(liveResourceStats(view?.live.fleet));

	/** Per-node rows, busiest CPU first. */
	const rows = $derived(
		(view?.live.nodes ?? [])
			.map((node) => ({
				node,
				series: history?.nodes.find((item) => item.nodeId === node.id) ?? null,
				summary: nodeSummaries.get(node.id) ?? null
			}))
			.sort((a, b) => (b.summary?.cpuAvg ?? -1) - (a.summary?.cpuAvg ?? -1))
	);

	const scopeName = $derived(
		view?.node ? (history?.nodes.find((node) => node.nodeId === view.node)?.name ?? 'node') : null
	);
	const toneOf = (pct: number | null) =>
		pct === null
			? ''
			: pct >= 85
				? '[&_[data-slot=progress-indicator]]:bg-destructive'
				: pct >= 70
					? '[&_[data-slot=progress-indicator]]:bg-warning'
					: '';
</script>

<svelte:head>
	<title>Usage history · Servers · Yoal</title>
</svelte:head>

<PageHeader
	eyebrow="System"
	title="Usage history"
	description="CPU, memory, load and disk on every server, now and over time. Each heartbeat adds a point: minute detail for two days, hourly for ninety."
	bordered={false}
>
	{#if view && view.live.fleet.online > 0}
		<Badge variant="outline">
			<ServerIcon class="size-3.5" />
			{view.live.fleet.reporting} of {view.live.fleet.online} online {plural(
				view.live.fleet.online,
				'node'
			)} reporting
		</Badge>
	{/if}
</PageHeader>

{#if !data.denied}
	<div class="mb-6"><InfraTabs /></div>
{/if}

{#if !view}
	<EmptyState
		icon={ServerIcon}
		title="Platform admin required"
		description="Resource history names every node on this install."
	/>
{:else}
	<div class="flex flex-col gap-6">
		<section aria-labelledby="resources-now" class="space-y-2">
			<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<h2 id="resources-now" class="text-sm font-medium">
					Now{scopeName ? ` on ${scopeName}` : ''}
				</h2>
				<p class="text-xs text-muted-foreground">From the last heartbeat of each online node</p>
			</div>
			{#if liveStats.length > 0}
				<StatStrip label="Current resources" stats={liveStats} />
			{:else}
				<p class="rounded-xl border px-4 py-3 text-sm text-muted-foreground">
					{view.live.fleet.online === 0
						? scopeName
							? `${scopeName} is not online, so there are no live figures. Its history is below.`
							: 'No node is online, so there are no live CPU, memory or disk figures.'
						: 'No online node has reported CPU, memory or disk figures yet. Agents send them with each heartbeat.'}
				</p>
			{/if}
		</section>

		<section aria-labelledby="resources-history" class="space-y-4">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div class="space-y-0.5">
					<h2 id="resources-history" class="text-base font-semibold">
						Last {view.range.label}
					</h2>
					<p class="text-xs text-muted-foreground">
						{interval === '1m' ? 'One point a minute' : 'One point an hour'} · times in UTC{live
							? ` · refreshes every ${REFRESH_MS / 1000}s`
							: ''}
					</p>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					{#if (history?.nodes.length ?? 0) > 1 || view.node}
						<div
							class="flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border bg-muted/30 p-0.5"
							role="group"
							aria-label="Node"
						>
							<Button
								href={view.allNodesHref}
								variant={view.node ? 'ghost' : 'secondary'}
								size="sm"
								class="h-7 px-2.5 text-xs"
								aria-current={view.node ? undefined : 'true'}
								data-sveltekit-noscroll
							>
								All nodes
							</Button>
							{#each view.nodeOptions as option (option.id)}
								<Button
									href={option.href}
									variant={view.node === option.id ? 'secondary' : 'ghost'}
									size="sm"
									class="h-7 px-2.5 text-xs"
									aria-current={view.node === option.id ? 'true' : undefined}
									data-sveltekit-noscroll
								>
									{option.name}
								</Button>
							{/each}
						</div>
					{/if}
					<RangePicker ranges={view.ranges} current={view.range.key} links={view.rangeLinks} />
				</div>
			</div>

			{#if !hasHistory}
				<EmptyState
					icon={HistoryIcon}
					title="No history in the last {view.range.label}"
					description="Every heartbeat adds a point, so the charts fill in from the moment this version runs. Nodes that are offline add nothing."
				/>
			{:else}
				<StatStrip label="Resources over the range" stats={rangeStats} />

				<div class="grid gap-4 xl:grid-cols-2">
					<Card.Root class="gap-3">
						<Card.Header>
							<Card.Title class="flex items-center gap-2 text-sm">
								<CpuIcon class="size-4 text-muted-foreground" /> CPU
							</Card.Title>
							<Card.Description>
								{compare
									? 'Share of each node’s cores in use; the fleet line weights nodes by core count.'
									: 'Share of all cores in use, averaged over each bucket, with the highest heartbeat in it.'}
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<MetricChart
								{buckets}
								series={cpuSeries}
								from={windowFrom}
								to={windowTo}
								{interval}
								format={percent}
								max={100}
								label="CPU use over the last {view.range.label}"
							/>
						</Card.Content>
					</Card.Root>

					<Card.Root class="gap-3">
						<Card.Header>
							<Card.Title class="flex items-center gap-2 text-sm">
								<MemoryStickIcon class="size-4 text-muted-foreground" /> Memory
							</Card.Title>
							<Card.Description>
								{compare
									? 'Share of each node’s memory in use.'
									: 'Memory in use, averaged over each bucket, with its peak.'}
							</Card.Description>
						</Card.Header>
						<Card.Content>
							{#if compare}
								<MetricChart
									{buckets}
									series={memorySeries}
									from={windowFrom}
									to={windowTo}
									{interval}
									format={percent}
									max={100}
									label="Memory use over the last {view.range.label}"
								/>
							{:else}
								<MetricChart
									{buckets}
									series={memorySeries}
									from={windowFrom}
									to={windowTo}
									{interval}
									format={bytes}
									reference={memoryTotal ? { label: 'Total', value: memoryTotal } : null}
									max={memoryTotal ?? undefined}
									label="Memory use over the last {view.range.label}"
								/>
							{/if}
						</Card.Content>
					</Card.Root>

					<Card.Root class="gap-3">
						<Card.Header>
							<Card.Title class="flex items-center gap-2 text-sm">
								<ActivityIcon class="size-4 text-muted-foreground" /> Load
							</Card.Title>
							<Card.Description>
								{compare
									? '1-minute load per logical CPU. Above 1.00, work is queueing for a core.'
									: `1-minute load average${singleCpus ? `; the dashed line is the node’s ${singleCpus} ${plural(singleCpus, 'CPU')}` : ''}.`}
							</Card.Description>
						</Card.Header>
						<Card.Content>
							<MetricChart
								{buckets}
								series={loadSeries}
								from={windowFrom}
								to={windowTo}
								{interval}
								format={ratio}
								reference={compare
									? { label: 'Saturated', value: 1 }
									: singleCpus
										? { label: 'CPUs', value: singleCpus }
										: null}
								label="Load over the last {view.range.label}"
							/>
						</Card.Content>
					</Card.Root>

					<Card.Root class="gap-3">
						<Card.Header>
							<Card.Title class="flex items-center gap-2 text-sm">
								<HardDriveIcon class="size-4 text-muted-foreground" /> Disk
							</Card.Title>
							<Card.Description>
								{compare
									? 'Share of each node’s data volume in use.'
									: summary
										? `Space used on the data volume. ${forecastText(summary)}.`
										: 'Space used on the data volume.'}
							</Card.Description>
						</Card.Header>
						<Card.Content>
							{#if compare}
								<MetricChart
									{buckets}
									series={diskSeries}
									from={windowFrom}
									to={windowTo}
									{interval}
									format={percent}
									max={100}
									label="Disk use over the last {view.range.label}"
								/>
							{:else}
								<MetricChart
									{buckets}
									series={diskSeries}
									from={windowFrom}
									to={windowTo}
									{interval}
									format={bytes}
									reference={diskTotal ? { label: 'Size', value: diskTotal } : null}
									label="Disk use over the last {view.range.label}"
								/>
							{/if}
						</Card.Content>
					</Card.Root>
				</div>
			{/if}
		</section>

		{#if rows.length > 0}
			<Card.Root class="gap-0 py-0">
				<Card.Header class="border-b py-4">
					<Card.Title class="flex items-center gap-2">
						<ServerIcon class="size-4 text-muted-foreground" /> Nodes
						<Badge variant="secondary" class="tabular-nums">{rows.length}</Badge>
					</Card.Title>
					<Card.Description>
						Now, and averaged over the last {view.range.label}. Busiest first.
					</Card.Description>
				</Card.Header>
				<div class="overflow-x-auto">
					<table class="w-full min-w-[56rem] text-sm">
						<thead class="text-xs text-muted-foreground">
							<tr class="border-b">
								<th class="px-4 py-2 text-left font-medium">Node</th>
								<th class="px-4 py-2 text-left font-medium">CPU now</th>
								<th class="px-4 py-2 text-left font-medium">CPU over range</th>
								<th class="px-4 py-2 text-left font-medium">Memory</th>
								<th class="px-4 py-2 text-left font-medium">Disk</th>
								<th class="px-4 py-2 text-right font-medium">Load</th>
								<th class="px-4 py-2 text-right font-medium">Up</th>
							</tr>
						</thead>
						<tbody>
							{#each rows as row (row.node.id)}
								{@const memoryPct = percentOf(row.node.memoryUsedBytes, row.node.memoryTotalBytes)}
								{@const diskPct = percentOf(row.node.diskUsedBytes, row.node.diskTotalBytes)}
								{@const online = row.node.status === 'online'}
								<tr class="border-b last:border-0 {online ? '' : 'text-muted-foreground'}">
									<td class="px-4 py-3">
										<a
											href={view.nodeOptions.find((option) => option.id === row.node.id)?.href ??
												resolve('/(dashboard)/resources')}
											class="flex items-center gap-2 font-medium hover:underline"
											data-sveltekit-noscroll
										>
											<StatusDot status={row.node.status} />
											{row.node.name}
										</a>
										<p class="pl-4 text-xs text-muted-foreground">
											{row.node.status}{row.node.cpus
												? ` · ${row.node.cpus} ${plural(row.node.cpus, 'CPU')}`
												: ''}
										</p>
									</td>
									<td class="px-4 py-3 align-top">
										{#if online && row.node.cpuPercent !== null}
											<p class="tabular-nums">{percent(row.node.cpuPercent)}</p>
											<Progress
												value={Math.min(100, row.node.cpuPercent)}
												class="mt-1 h-1 w-24 {toneOf(row.node.cpuPercent)}"
												aria-label="CPU {row.node.cpuPercent.toFixed(0)}%"
											/>
										{:else}
											<span class="text-muted-foreground">—</span>
										{/if}
									</td>
									<td class="px-4 py-3 align-top">
										{#if row.summary && row.summary.cpuAvg !== null && row.series}
											<div class="flex items-center gap-3">
												<div class="w-28">
													<Sparkline
														values={dense(row.series.points, buckets, (point) => point.cpuPercent)}
														color="var(--color-chart-1)"
														height={24}
													/>
												</div>
												<p class="text-xs text-muted-foreground tabular-nums">
													avg {percent(row.summary.cpuAvg)}{row.summary.cpuPeak
														? ` · peak ${percent(row.summary.cpuPeak.value)}`
														: ''}
												</p>
											</div>
										{:else}
											<span class="text-xs text-muted-foreground">No history</span>
										{/if}
									</td>
									<td class="px-4 py-3 align-top">
										{#if memoryPct !== null}
											<p class="tabular-nums">
												{formatBytes(row.node.memoryUsedBytes)}
												<span class="text-xs text-muted-foreground">
													/ {formatBytes(row.node.memoryTotalBytes)}</span
												>
											</p>
											<Progress
												value={Math.min(100, memoryPct)}
												class="mt-1 h-1 w-24 {toneOf(memoryPct)}"
												aria-label="Memory {memoryPct.toFixed(0)}%"
											/>
										{:else}
											<span class="text-muted-foreground">—</span>
										{/if}
									</td>
									<td class="px-4 py-3 align-top">
										{#if diskPct !== null}
											<p class="tabular-nums">
												{formatBytes(row.node.diskUsedBytes)}
												<span class="text-xs text-muted-foreground">
													/ {formatBytes(row.node.diskTotalBytes)}</span
												>
											</p>
											<Progress
												value={Math.min(100, diskPct)}
												class="mt-1 h-1 w-24 {toneOf(diskPct)}"
												aria-label="Disk {diskPct.toFixed(0)}%"
											/>
											{#if row.summary?.forecast?.daysToFull != null && row.summary.forecast.daysToFull < 60}
												<p class="mt-1 text-xs text-warning">
													Full in ~{Math.max(1, Math.round(row.summary.forecast.daysToFull))}
													{plural(Math.max(1, Math.round(row.summary.forecast.daysToFull)), 'day')}
												</p>
											{/if}
										{:else}
											<span class="text-muted-foreground">—</span>
										{/if}
									</td>
									<td class="px-4 py-3 text-right align-top tabular-nums">
										{row.node.load1 === null ? '—' : ratio(row.node.load1)}
									</td>
									<td class="px-4 py-3 text-right align-top text-xs text-muted-foreground">
										{online && row.node.uptimeSeconds !== null
											? formatDuration(row.node.uptimeSeconds)
											: '—'}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			</Card.Root>
		{/if}
	</div>
{/if}
