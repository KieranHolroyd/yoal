<script lang="ts">
	/**
	 * An uptime rule's results (docs/ALERTS.md §9, D423): uptime % over 24 h / 7 d / 30 d / 90 d,
	 * each location's last result, response time per location over the chosen range, and 90 daily
	 * bars. Read from `check_results` and `check_daily` through `/rules/:id/uptime`.
	 */
	import type { UptimeDay, UptimePoint } from '@yoal/contracts';
	import { createQuery } from '@tanstack/svelte-query';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { errorText } from '#lib/query.js';
	import { formatDateTime, formatRelative } from '../../_lib/format.js';
	import { getUptimeReport, keys } from './api.js';

	let { ruleId }: { ruleId: string } = $props();

	const RANGES = [
		{ hours: 6, label: '6 h' },
		{ hours: 24, label: '24 h' },
		{ hours: 168, label: '7 d' }
	];
	let hours = $state(24);

	const report = createQuery(() => ({
		queryKey: keys.uptime(ruleId, hours),
		queryFn: ({ signal }) => getUptimeReport(ruleId, hours, signal),
		refetchInterval: 60_000
	}));
	const data = $derived(report.data);

	const COLORS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#0891b2', '#db2777'];

	function percent(value: number | null): string {
		if (value === null) return '—';
		const pct = value * 100;
		return `${pct >= 99.995 ? '100' : pct.toFixed(pct >= 99 ? 2 : 1)}%`;
	}

	// --- response time chart ------------------------------------------------------------------------

	const W = 720;
	const H = 180;
	const PAD = { left: 44, right: 8, top: 8, bottom: 20 };

	const chart = $derived.by(() => {
		const points = data?.points ?? [];
		if (points.length === 0) return null;
		const to = Date.now();
		const from = to - hours * 3_600_000;
		const max = Math.max(50, ...points.map((point) => point.latencyMs ?? 0)) * 1.1;
		const x = (at: number) => PAD.left + ((at - from) / (to - from)) * (W - PAD.left - PAD.right);
		const y = (ms: number) => PAD.top + (1 - ms / max) * (H - PAD.top - PAD.bottom);
		const byLocation: Record<string, UptimePoint[]> = {};
		for (const point of points) (byLocation[point.location] ??= []).push(point);
		const labels = new Map(data!.locations.map((item) => [item.location, item.label]));
		const series = Object.entries(byLocation).map(([location, list], index) => {
			let path = '';
			let pen = false;
			for (const point of list) {
				if (!point.ok || point.latencyMs === null) {
					pen = false;
					continue;
				}
				path += `${pen ? 'L' : 'M'}${x(Date.parse(point.at)).toFixed(1)},${y(point.latencyMs).toFixed(1)}`;
				pen = true;
			}
			return {
				location,
				label: labels.get(location) ?? location,
				color: COLORS[index % COLORS.length],
				path,
				failures: list.filter((point) => !point.ok).map((point) => x(Date.parse(point.at)))
			};
		});
		const ticks = [0, 0.5, 1].map((share) => ({
			y: y(max * share),
			label: `${Math.round(max * share)} ms`
		}));
		return { series, ticks };
	});

	function dayTitle(day: UptimeDay): string {
		if (day.uptime === null) return `${day.day}: no checks`;
		return `${day.day}: ${percent(day.uptime)} up (${day.up}/${day.total})${day.avgLatencyMs !== null ? `, ${Math.round(day.avgLatencyMs)} ms avg` : ''}`;
	}

	function dayClass(day: UptimeDay): string {
		if (day.uptime === null) return 'bg-muted';
		if (day.uptime >= 0.999) return 'bg-success';
		if (day.uptime >= 0.95) return 'bg-warning';
		return 'bg-destructive';
	}
</script>

<Card.Root>
	<Card.Header class="flex flex-row flex-wrap items-start justify-between gap-2">
		<div class="space-y-1">
			<Card.Title class="text-sm">Uptime</Card.Title>
			<Card.Description>Response time per location; red ticks are failed checks.</Card.Description>
		</div>
		<div class="inline-flex rounded-lg bg-muted p-0.5" role="radiogroup" aria-label="Range">
			{#each RANGES as range (range.hours)}
				<button
					type="button"
					role="radio"
					aria-checked={hours === range.hours}
					class="rounded-md px-3 py-1 text-xs font-medium {hours === range.hours
						? 'bg-background shadow-xs'
						: 'text-muted-foreground hover:text-foreground'}"
					onclick={() => (hours = range.hours)}>{range.label}</button
				>
			{/each}
		</div>
	</Card.Header>
	<Card.Content class="space-y-5">
		{#if report.isPending}
			<Skeleton class="h-48" />
		{:else if report.error}
			<Notice tone="danger" title="Could not load uptime results">{errorText(report.error)}</Notice>
		{:else if data}
			<dl class="grid grid-cols-2 gap-3 sm:grid-cols-4">
				{#each [{ label: '24 hours', value: data.uptime.day }, { label: '7 days', value: data.uptime.week }, { label: '30 days', value: data.uptime.month }, { label: '90 days', value: data.uptime.quarter }] as stat (stat.label)}
					<div class="rounded-lg border px-3 py-2">
						<dt class="text-xs text-muted-foreground">{stat.label}</dt>
						<dd class="text-lg font-semibold tabular-nums">{percent(stat.value)}</dd>
					</div>
				{/each}
			</dl>

			<ul class="grid gap-1.5 sm:grid-cols-2">
				{#each data.locations as location, index (location.location)}
					<li class="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
						<span
							class="size-2.5 shrink-0 rounded-full"
							style:background-color={COLORS[index % COLORS.length]}
							aria-hidden="true"
						></span>
						<span class="min-w-0 flex-1 truncate">{location.label}</span>
						{#if location.lastOk === null}
							<Badge variant="neutral">No results yet</Badge>
						{:else}
							<Badge variant={location.lastOk ? 'success' : 'danger'}
								>{location.lastOk ? 'Up' : 'Down'}</Badge
							>
							<span
								class="text-xs text-muted-foreground tabular-nums"
								title={location.lastAt ? formatDateTime(location.lastAt) : ''}
								>{location.lastOk
									? `${location.lastLatencyMs ?? '?'} ms`
									: (location.lastError ?? `HTTP ${location.lastStatus}`)} · {location.lastAt
									? formatRelative(location.lastAt)
									: ''}</span
							>
						{/if}
					</li>
				{/each}
			</ul>

			{#if chart}
				<svg
					viewBox="0 0 {W} {H}"
					class="h-48 w-full"
					role="img"
					aria-label="Response time over the last {hours} hours"
					preserveAspectRatio="none"
				>
					{#each chart.ticks as tick (tick.label)}
						<line
							x1={PAD.left}
							x2={W - PAD.right}
							y1={tick.y}
							y2={tick.y}
							class="stroke-border"
							stroke-dasharray="2 3"
						/>
						<text
							x={PAD.left - 4}
							y={tick.y + 3}
							text-anchor="end"
							class="fill-muted-foreground text-[9px]">{tick.label}</text
						>
					{/each}
					{#each chart.series as series (series.location)}
						<path d={series.path} fill="none" stroke={series.color} stroke-width="1.5" />
						{#each series.failures as fx, index (index)}
							<line
								x1={fx}
								x2={fx}
								y1={H - PAD.bottom - 8}
								y2={H - PAD.bottom}
								class="stroke-destructive"
								stroke-width="2"
							/>
						{/each}
					{/each}
				</svg>
			{:else}
				<p class="py-8 text-center text-sm text-muted-foreground">
					No checks in the last {hours} hours yet.
				</p>
			{/if}

			<div class="space-y-1.5">
				<p class="text-xs font-medium text-muted-foreground">Last 90 days</p>
				<div class="flex h-8 gap-px" role="list" aria-label="Daily uptime, last 90 days">
					{#each data.days as day (day.day)}
						<span
							role="listitem"
							class="min-w-0 flex-1 rounded-[1px] {dayClass(day)}"
							title={dayTitle(day)}
							aria-label={dayTitle(day)}
						></span>
					{/each}
				</div>
				<div class="flex justify-between text-[11px] text-muted-foreground">
					<span>90 days ago</span><span>Today</span>
				</div>
			</div>
		{/if}
	</Card.Content>
</Card.Root>
