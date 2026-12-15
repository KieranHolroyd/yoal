<script lang="ts">
	/* The Explorer links are relative query strings built by `logExplorerHref`. */
	/* eslint svelte/no-navigation-without-resolve: ['error', { ignoreLinks: true }] */
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import ListTreeIcon from '@lucide/svelte/icons/list-tree';
	import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
	import { logExplorerHref, type LogRecord, type LogTraceSpan } from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { SEVERITY_TONES } from '#lib/logs/record.js';
	import PageHeader from '../../../_lib/PageHeader.svelte';
	import Panel from '../../../_lib/Panel.svelte';
	import type { PageProps } from './$types';

	/**
	 * Trace waterfall (docs/LOGS.md §9.3, D430): one row per span (or service), positioned on the
	 * trace's own timeline, with the lines of the selected row underneath.
	 */
	let { data }: PageProps = $props();

	const trace = $derived(data.trace);
	const total = $derived(Math.max(1, trace?.durationMs ?? 0));
	let selected = $state<string | null>(null);
	const recordsById = $derived(
		new Map((trace?.records ?? []).map((record) => [record.id, record]))
	);
	const selectedSpan = $derived(trace?.spans.find((span) => span.key === selected) ?? null);
	const shown = $derived<LogRecord[]>(
		selectedSpan
			? selectedSpan.recordIds
					.map((id) => recordsById.get(id))
					.filter((record): record is LogRecord => record !== undefined)
			: (trace?.records ?? [])
	);
	const explorerHref = $derived(
		trace
			? logExplorerHref({ q: `trace:${trace.traceId}`, scopes: [], from: trace.from, to: trace.to })
			: '/logs'
	);

	function offset(span: LogTraceSpan): number {
		if (!trace?.start) return 0;
		return ((span.start - trace.start) / total) * 100;
	}
	function width(span: LogTraceSpan): number {
		return Math.max(0.4, (span.durationMs / total) * 100);
	}
	function ms(value: number): string {
		if (value < 1) return '<1 ms';
		if (value < 1000) return `${Math.round(value)} ms`;
		if (value < 60_000) return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)} s`;
		return `${(value / 60_000).toFixed(1)} min`;
	}
	function clock(ts: number): string {
		const date = new Date(ts);
		return `${date.toISOString().slice(11, 23)}`;
	}
	function barTone(span: LogTraceSpan): string {
		if (span.errors > 0) return 'bg-destructive/80';
		if (span.source === 'access') return 'bg-muted-foreground/50';
		return 'bg-brand/70';
	}
</script>

<svelte:head>
	<title>Trace {data.traceId.slice(0, 12)} · Logs · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		eyebrow="Logs"
		title="Trace {data.traceId.length > 24 ? `${data.traceId.slice(0, 24)}…` : data.traceId}"
		description="Every line that carries this trace id, plus the edge's access line for each of its requests, laid out by service and span."
	>
		<Button variant="outline" size="sm" href="/logs"><ArrowLeftIcon />Logs</Button>
		<Button variant="outline" size="sm" href={explorerHref}
			><ScrollTextIcon />Open in Explorer</Button
		>
	</PageHeader>

	{#if data.problem}
		<Notice tone="danger">{data.problem}</Notice>
	{:else if !trace || trace.records.length === 0}
		<Notice tone="info">
			No lines you can read carry this trace id {data.around
				? 'within 12 hours of that line'
				: 'in the last 24 hours'}.
		</Notice>
	{:else}
		{#if trace.truncated}
			<Notice tone="warning">
				This trace has more than {trace.records.length.toLocaleString('en-GB')} lines; the waterfall shows
				the first ones.
			</Notice>
		{/if}
		{#each trace.warnings as warning (warning.code)}
			<Notice tone="info">{warning.message}</Notice>
		{/each}

		<dl class="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
			<div>
				<dt class="text-xs text-muted-foreground">Duration</dt>
				<dd class="font-medium tabular-nums">{ms(trace.durationMs)}</dd>
			</div>
			<div>
				<dt class="text-xs text-muted-foreground">Started</dt>
				<dd class="font-medium tabular-nums">
					{trace.start ? new Date(trace.start).toLocaleString('en-GB') : '—'}
				</dd>
			</div>
			<div>
				<dt class="text-xs text-muted-foreground">Services</dt>
				<dd class="font-medium">{trace.services.length}</dd>
			</div>
			<div>
				<dt class="text-xs text-muted-foreground">Lines</dt>
				<dd class="font-medium tabular-nums">{trace.records.length.toLocaleString('en-GB')}</dd>
			</div>
		</dl>

		<Panel title="Waterfall" icon={ListTreeIcon} count={trace.spans.length} flush>
			<ul class="divide-y text-sm">
				{#each trace.spans as span (span.key)}
					<li>
						<button
							type="button"
							class="grid w-full grid-cols-[minmax(10rem,18rem)_1fr_5rem] items-center gap-3 px-4 py-2 text-left hover:bg-muted/50 {selected ===
							span.key
								? 'bg-muted'
								: ''}"
							onclick={() => (selected = selected === span.key ? null : span.key)}
							aria-pressed={selected === span.key}
						>
							<span
								class="min-w-0 truncate"
								style="padding-left: {span.depth * 0.75}rem"
								title={span.label}
							>
								<span class="font-medium">{span.service}</span>
								{#if span.source === 'access'}
									<Badge variant="outline" class="ml-1">edge</Badge>
								{:else if span.spanId}
									<span class="ml-1 font-mono text-xs text-muted-foreground"
										>{span.spanId.slice(0, 8)}</span
									>
								{/if}
								{#if span.errors > 0}
									<Badge variant="destructive" class="ml-1"
										>{span.errors} error{span.errors === 1 ? '' : 's'}</Badge
									>
								{/if}
							</span>
							<span class="relative h-4 rounded bg-muted/40" aria-hidden="true">
								<span
									class="absolute inset-y-0 rounded {barTone(span)}"
									style="left: {offset(span)}%; width: {width(span)}%"
								></span>
							</span>
							<span
								class="text-right text-xs text-muted-foreground tabular-nums"
								title={span.durationSource === 'attribute'
									? 'Stated by a line (duration_ms)'
									: 'First to last line'}
							>
								{ms(span.durationMs)}{span.durationSource === 'lines' ? '*' : ''}
							</span>
						</button>
					</li>
				{/each}
			</ul>
			{#snippet footer()}
				<p class="px-4 py-2 text-xs text-muted-foreground">
					* first to last line; other durations are stated by a line (<code>duration_ms</code>).
					Select a row to see its lines.
				</p>
			{/snippet}
		</Panel>

		<Panel
			title={selectedSpan ? `Lines from ${selectedSpan.service}` : 'All lines'}
			icon={ScrollTextIcon}
			count={shown.length}
			flush
		>
			<ol class="divide-y font-mono text-xs">
				{#each shown as record (record.id)}
					<li class="flex gap-3 px-4 py-1.5">
						<span class="shrink-0 text-muted-foreground tabular-nums">{clock(record.ts)}</span>
						<span class="w-8 shrink-0 {SEVERITY_TONES[record.severity].chip}">
							{SEVERITY_TONES[record.severity].short}
						</span>
						<span class="w-28 shrink-0 truncate text-muted-foreground"
							>{record.scopeName ?? record.scope.id}</span
						>
						<span
							class="min-w-0 break-words whitespace-pre-wrap {SEVERITY_TONES[record.severity].text}"
							>{record.body}</span
						>
					</li>
				{/each}
			</ol>
		</Panel>
	{/if}
</div>
