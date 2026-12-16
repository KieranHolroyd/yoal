<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import ActivityIcon from '@lucide/svelte/icons/activity';
	import ChartColumnIcon from '@lucide/svelte/icons/chart-column';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import DataTable, { type DataColumn } from '#lib/components/yoal/DataTable.svelte';
	import MetricChart from '#lib/components/yoal/MetricChart.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import StatStrip from '../../_lib/service/StatStrip.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import KeyBudgets from './KeyBudgets.svelte';
	import { compact, taskLabel } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const area = $derived(data.aiArea);
	const usage = $derived(data.usage);
	const rows = $derived(usage?.rows ?? []);
	const totals = $derived(usage?.totals);

	const HOUR = 3_600_000;

	function setParam(key: string, value: string) {
		const url = new URL(page.url.href);
		if (value) url.searchParams.set(key, value);
		else url.searchParams.delete(key);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- same page, only the query changes
		void goto(url, { replace: true });
	}

	const csvHref = $derived(
		`/api/v1/ai/usage?format=csv&from=${data.from}&to=${data.to}${data.keyId ? `&keyId=${encodeURIComponent(data.keyId)}` : ''}`
	);

	const errorRate = $derived(
		totals && totals.requests > 0 ? Math.round((totals.errors / totals.requests) * 1000) / 10 : 0
	);
	const cacheHitRate = $derived(
		totals && totals.requests > 0
			? Math.round(((totals.cacheHits ?? 0) / totals.requests) * 1000) / 10
			: 0
	);
	const stats = $derived([
		{
			label: 'Requests',
			value: compact(totals?.requests ?? 0),
			caption: errorRate ? `${errorRate}% failed` : 'none failed'
		},
		{
			label: 'Cache hit rate',
			value: totals?.requests ? `${cacheHitRate}%` : '—',
			caption: totals?.cacheHits
				? `${compact(totals.cacheHits)} served from cache`
				: 'no cache hits'
		},
		{
			label: 'Tokens',
			value: compact((totals?.inputTokens ?? 0) + (totals?.outputTokens ?? 0)),
			caption: `${compact(totals?.inputTokens ?? 0)} in · ${compact(totals?.outputTokens ?? 0)} out${totals?.cachedTokens ? ` · ${compact(totals.cachedTokens)} cached` : ''}`
		},
		{
			label: 'Images & pages',
			value: compact((totals?.images ?? 0) + (totals?.pages ?? 0)),
			caption: `${compact(totals?.images ?? 0)} images · ${compact(totals?.pages ?? 0)} pages`
		},
		{
			label: 'Audio',
			value: compact(Math.round(totals?.audioSeconds ?? 0)),
			unit: 's',
			caption: 'transcribed or spoken'
		}
	]);

	// Hourly series for the chart.
	const buckets = $derived.by(() => {
		const out: Array<{ start: number; end: number }> = [];
		for (let start = data.from; start < data.to; start += HOUR)
			out.push({ start, end: start + HOUR });
		return out;
	});
	const series = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a throwaway builder, not state
		const requests = new Map<number, number>();
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a throwaway builder, not state
		const errors = new Map<number, number>();
		for (const row of rows) {
			requests.set(row.hour, (requests.get(row.hour) ?? 0) + row.requests);
			errors.set(row.hour, (errors.get(row.hour) ?? 0) + row.errors);
		}
		return [
			{
				label: 'Requests',
				color: 'var(--color-chart-1)',
				values: buckets.map((bucket) => requests.get(bucket.start) ?? 0),
				fill: true
			},
			{
				label: 'Errors',
				color: 'var(--color-destructive)',
				values: buckets.map((bucket) => errors.get(bucket.start) ?? 0)
			}
		];
	});

	interface Breakdown {
		id: string;
		label: string;
		detail: string;
		requests: number;
		errors: number;
		cacheHits: number;
		tokens: number;
		latencyMs: number;
	}

	function group(
		keyOf: (row: (typeof rows)[number]) => string,
		labelOf: (id: string) => { label: string; detail: string }
	) {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a throwaway builder, not state
		const map = new Map<string, Breakdown & { latencyWeight: number; tasks: Set<string> }>();
		for (const row of rows) {
			const id = keyOf(row);
			const entry = map.get(id) ?? {
				id,
				...labelOf(id),
				requests: 0,
				errors: 0,
				cacheHits: 0,
				tokens: 0,
				latencyMs: 0,
				latencyWeight: 0,
				tasks: new Set<string>()
			};
			entry.requests += row.requests;
			entry.errors += row.errors;
			entry.cacheHits += row.cacheHits ?? 0;
			entry.tokens += row.inputTokens + row.outputTokens;
			entry.latencyWeight += row.avgLatencyMs * row.requests;
			entry.tasks.add(row.task);
			map.set(id, entry);
		}
		return [...map.values()].map((entry) => ({
			id: entry.id,
			label: entry.label,
			detail: entry.detail || [...entry.tasks].map(taskLabel).join(', '),
			requests: entry.requests,
			errors: entry.errors,
			cacheHits: entry.cacheHits,
			tokens: entry.tokens,
			latencyMs: entry.requests ? Math.round(entry.latencyWeight / entry.requests) : 0
		}));
	}

	const keyNames = $derived(new Map(data.keys.map((key) => [key.id, key])));
	const byRoute = $derived(
		group(
			(row) => row.route,
			(id) => ({ label: id, detail: '' })
		)
	);
	const byKey = $derived(
		group(
			(row) => row.keyId ?? '',
			(id) => {
				const key = keyNames.get(id);
				if (!id) return { label: 'Workload identity', detail: 'Attached projects without a key' };
				return key
					? { label: key.name, detail: `${key.start}…${key.revoked ? ' · revoked' : ''}` }
					: { label: id, detail: 'Deleted key' };
			}
		)
	);

	const columns = (title: string): DataColumn<Breakdown>[] => [
		{ id: 'label', header: title, value: (row) => row.label, cell: labelCell, class: 'pl-4' },
		{
			id: 'requests',
			header: 'Requests',
			value: (row) => row.requests,
			descFirst: true,
			cell: requestsCell,
			class: 'text-right tabular-nums'
		},
		{
			id: 'tokens',
			header: 'Tokens',
			value: (row) => row.tokens,
			descFirst: true,
			cell: tokensCell,
			class: 'hidden sm:table-cell text-right tabular-nums'
		},
		{
			id: 'latency',
			header: 'Avg latency',
			value: (row) => row.latencyMs,
			descFirst: true,
			cell: latencyCell,
			class: 'hidden md:table-cell pr-4 text-right tabular-nums'
		}
	];
</script>

<svelte:head>
	<title>AI usage · Yoal</title>
</svelte:head>

{#snippet labelCell(row: Breakdown)}
	<span class="block truncate font-mono text-sm">{row.label}</span>
	<span class="block truncate text-xs text-muted-foreground">{row.detail}</span>
{/snippet}

{#snippet requestsCell(row: Breakdown)}
	{compact(row.requests)}
	{#if row.cacheHits}<span class="block text-xs text-muted-foreground"
			>{Math.round((row.cacheHits / Math.max(1, row.requests)) * 100)}% cached</span
		>{/if}
	{#if row.errors}<span class="block text-xs text-destructive">{compact(row.errors)} failed</span
		>{/if}
{/snippet}

{#snippet tokensCell(row: Breakdown)}
	{row.tokens ? compact(row.tokens) : '—'}
{/snippet}

{#snippet latencyCell(row: Breakdown)}
	{row.latencyMs ? `${row.latencyMs} ms` : '—'}
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.ai.usage"
		title="Usage"
		description="Every gateway call, counted by the hour. Prompts and responses are not stored unless a policy turns on full logging."
	>
		<Button variant="outline" href={csvHref} download>
			<DownloadIcon />
			Export CSV
		</Button>
	</PageHeader>

	<AiGate {area}>
		<div class="flex flex-wrap items-center gap-3">
			<ToggleGroup.Root
				type="single"
				variant="outline"
				size="sm"
				value={data.range}
				onValueChange={(value) => value && setParam('range', value === '7d' ? '' : value)}
				aria-label="Time range"
			>
				<ToggleGroup.Item value="24h">24 hours</ToggleGroup.Item>
				<ToggleGroup.Item value="7d">7 days</ToggleGroup.Item>
				<ToggleGroup.Item value="30d">30 days</ToggleGroup.Item>
			</ToggleGroup.Root>
			{#if data.keys.length > 0}
				<NativeSelect.Root
					size="sm"
					value={data.keyId}
					onchange={(event) => setParam('key', (event.currentTarget as HTMLSelectElement).value)}
					aria-label="Filter by key"
				>
					<NativeSelect.Option value="">All keys</NativeSelect.Option>
					{#each data.keys as key (key.id)}
						<NativeSelect.Option value={key.id}
							>{key.name}{key.revoked ? ' (revoked)' : ''}</NativeSelect.Option
						>
					{/each}
				</NativeSelect.Root>
			{/if}
		</div>

		<StatStrip {stats} label="Gateway usage in the selected range" />

		<KeyBudgets keys={data.keys} budgets={data.budgets} keyId={data.keyId} />

		{#if rows.length === 0}
			<EmptyState
				icon={ActivityIcon}
				title="No calls in this range"
				description="Usage appears here within a minute or two of the first request through the gateway."
			/>
		{:else}
			<Panel title="Requests per hour" icon={ChartColumnIcon}>
				<MetricChart
					{buckets}
					{series}
					from={data.from}
					to={data.to}
					interval="1h"
					format={(value) => compact(Math.round(value))}
					label="Gateway requests and errors per hour"
					class="h-56"
				/>
			</Panel>

			<div class="grid gap-6 xl:grid-cols-2">
				<Panel title="By model" icon={LayersIcon} count={byRoute.length} flush>
					<DataTable
						label="Usage by model"
						rows={byRoute}
						columns={columns('Model')}
						rowId={(row) => row.id}
						sort={{ id: 'requests', desc: true }}
					/>
				</Panel>
				<Panel title="By key" icon={KeyRoundIcon} count={byKey.length} flush>
					<DataTable
						label="Usage by key"
						rows={byKey}
						columns={columns('Key')}
						rowId={(row) => row.id || 'workload'}
						sort={{ id: 'requests', desc: true }}
					/>
				</Panel>
			</div>
		{/if}
	</AiGate>
</div>
