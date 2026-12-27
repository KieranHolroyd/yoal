import {
	databaseEngineRegistry,
	databaseReportedMetrics,
	type DatabaseEngine
} from '@yoal/contracts';
import type { DatabaseChartBucket, DatabaseTotals } from './database-series.js';

/**
 * What the Metrics tab shows per engine (D524). Which figures exist comes from
 * `databaseReportedMetrics`; this module adds the words an engine's users know them by.
 */

interface EngineWords {
	/** What `items` counts. */
	items: string;
	/** What the engine's own memory holds. */
	memory: string;
	/** What the cache hit ratio measures. */
	cache: string;
	queries: string;
	/** What `tup*` counts. */
	rows: string;
}

const SQL_WORDS = { items: 'Rows', queries: 'Queries', rows: 'Rows' };
const KEY_VALUE_WORDS: EngineWords = {
	items: 'Keys',
	memory: 'Dataset memory. Writes are refused at the limit; no keys are evicted.',
	cache: 'Key lookups that found the key.',
	queries: 'Commands',
	rows: 'Keys'
};
const INNODB_WORDS: EngineWords = {
	...SQL_WORDS,
	memory: 'Data held in the InnoDB buffer pool.',
	cache: 'Pages served from the InnoDB buffer pool instead of disk.'
};
const WORDS: Record<DatabaseEngine, EngineWords> = {
	postgres: {
		...SQL_WORDS,
		memory: '',
		cache: 'Blocks served from shared buffers instead of disk.'
	},
	mysql: INNODB_WORDS,
	mariadb: INNODB_WORDS,
	mongodb: {
		items: 'Documents',
		memory: 'Data held in the WiredTiger cache.',
		cache: 'Pages served from the WiredTiger cache instead of disk.',
		queries: 'Operations',
		rows: 'Documents'
	},
	valkey: KEY_VALUE_WORDS,
	redis: KEY_VALUE_WORDS,
	clickhouse: {
		...SQL_WORDS,
		memory: 'Memory tracked by the server. Queries are refused at the limit.',
		cache: 'Index marks served from the mark cache instead of disk.'
	}
};

export interface PanelSeries {
	label: string;
	color: string;
	values: Array<number | null>;
	fill?: boolean;
}

export interface MetricPanel {
	id: string;
	title: string;
	description: string;
	/** Accessible description of the chart. */
	label: string;
	format: 'bytes' | 'rate' | 'count' | 'percent';
	reference?: { label: string; value: number } | null;
	max?: number;
	series: PanelSeries[];
}

export interface PanelInput {
	engine: DatabaseEngine;
	buckets: DatabaseChartBucket[];
	/** `per minute`, or the averaged span of a longer range. */
	ratePer: string;
	/** Added to gauge descriptions on longer ranges, e.g. `, 15 min averages`. */
	averaged: string;
	storageBytes: number;
}

const BLUE = 'var(--color-chart-1)';
const SECOND = 'var(--color-chart-2)';
const THIRD = 'var(--color-chart-3)';
const FOURTH = 'var(--color-chart-4)';
const BAD = 'var(--color-destructive)';

export function metricPanels({
	engine,
	buckets,
	ratePer,
	averaged,
	storageBytes
}: PanelInput): MetricPanel[] {
	const has = databaseReportedMetrics(engine);
	const words = WORDS[engine];
	const pick = (key: Exclude<keyof DatabaseChartBucket, 'start' | 'end'>) =>
		buckets.map((bucket) => bucket[key]);
	const top = (key: 'maxConnections' | 'engineMemoryLimitBytes') =>
		buckets.reduce((max, bucket) => Math.max(max, bucket[key]), 0);
	const limit = (label: string, value: number) => (value > 0 ? { label, value } : null);

	const panels: MetricPanel[] = [
		{
			id: 'size',
			title: 'Size',
			description: 'On-disk size of the database.',
			label: 'Database size over time',
			format: 'bytes',
			reference: { label: 'budget', value: storageBytes },
			series: [{ label: 'size', color: BLUE, values: pick('sizeBytes'), fill: true }]
		}
	];
	if (has.has('engineMemoryBytes'))
		panels.push({
			id: 'memory',
			title: 'Engine memory',
			description: words.memory,
			label: 'Engine memory over time',
			format: 'bytes',
			reference: limit('limit', top('engineMemoryLimitBytes')),
			series: [{ label: 'used', color: BLUE, values: pick('engineMemoryBytes'), fill: true }]
		});
	panels.push({
		id: 'connections',
		title: 'Connections',
		description: has.has('connectionsActive')
			? `Active and idle connections${averaged}.`
			: `Connected clients${averaged}.`,
		label: 'Connections over time',
		format: 'rate',
		reference: limit('max', top('maxConnections')),
		series: has.has('connectionsActive')
			? [
					{ label: 'active', color: BLUE, values: pick('connectionsActive') },
					{ label: 'idle', color: SECOND, values: pick('connectionsIdle') }
				]
			: [{ label: 'connected', color: BLUE, values: pick('connectionsTotal') }]
	});
	if (has.has('queries'))
		panels.push({
			id: 'queries',
			title: words.queries,
			description: `${words.queries} ${ratePer}${has.has('failedQueries') ? ', and how many failed' : ''}.`,
			label: `${words.queries} per minute over time`,
			format: 'count',
			series: [
				{ label: 'total', color: SECOND, values: pick('queriesPerMinute'), fill: true },
				...(has.has('failedQueries')
					? [{ label: 'failed', color: BAD, values: pick('failedPerMinute') }]
					: [])
			]
		});
	if (has.has('xactCommit'))
		panels.push({
			id: 'transactions',
			title: 'Transactions',
			description:
				engine === 'postgres'
					? `Commits and rollbacks ${ratePer}.`
					: `Explicit COMMIT and ROLLBACK statements ${ratePer}; autocommitted ones are not counted.`,
			label: 'Transactions per minute over time',
			format: 'count',
			series: [
				{ label: 'commit', color: SECOND, values: pick('commitPerMinute'), fill: true },
				{ label: 'rollback', color: BAD, values: pick('rollbackPerMinute') }
			]
		});
	panels.push({
		id: 'cache',
		title: 'Cache hit ratio',
		description: words.cache,
		label: 'Cache hit ratio over time',
		format: 'percent',
		max: 1,
		series: [{ label: 'hit ratio', color: THIRD, values: pick('cacheHitRatio') }]
	});
	if (has.has('tupInserted'))
		panels.push({
			id: 'written',
			title: `${words.rows} written`,
			description: `${words.rows} ${has.has('tupUpdated') ? 'inserted, updated and deleted' : 'inserted'} ${ratePer}.`,
			label: `${words.rows} written per minute over time`,
			format: 'count',
			series: [
				{
					label: words.rows.toLowerCase(),
					color: FOURTH,
					values: pick('rowsWrittenPerMinute'),
					fill: true
				}
			]
		});
	if (has.has('expiredKeys'))
		panels.push({
			id: 'expired',
			title: 'Expired and evicted keys',
			description: `Keys that reached their TTL, and keys dropped to free memory, ${ratePer}.`,
			label: 'Expired and evicted keys per minute over time',
			format: 'count',
			series: [
				{ label: 'expired', color: BLUE, values: pick('expiredPerMinute') },
				{ label: 'evicted', color: BAD, values: pick('evictedPerMinute') }
			]
		});
	if (has.has('networkInBytes'))
		panels.push({
			id: 'network',
			title: 'Network',
			description: `Bytes exchanged with clients ${ratePer}.`,
			label: 'Network traffic per minute over time',
			format: 'bytes',
			series: [
				{ label: 'received', color: BLUE, values: pick('networkInPerMinute') },
				{ label: 'sent', color: SECOND, values: pick('networkOutPerMinute') }
			]
		});
	return panels;
}

export interface MetricStat {
	label: string;
	value: number | null;
	format: 'compact' | 'count' | 'percent';
	caption: string;
}

/** The four figures above the charts. */
export function metricSummary(engine: DatabaseEngine, totals: DatabaseTotals): MetricStat[] {
	const has = databaseReportedMetrics(engine);
	const words = WORDS[engine];
	const cache: MetricStat = {
		label: 'Cache hit ratio',
		value: totals.cacheHitRatio,
		format: 'percent',
		caption:
			engine === 'postgres'
				? 'Shared buffers vs disk'
				: databaseEngineRegistry[engine].family === 'key-value'
					? 'Lookups that found a key'
					: 'Cache vs disk'
	};
	const stats: MetricStat[] = has.has('queries')
		? [
				{
					label: words.queries,
					value: totals.queries,
					format: 'compact',
					caption: has.has('failedQueries') ? `${totals.failedQueries} failed` : 'In this window'
				},
				{ label: words.items, value: totals.latestItems, format: 'compact', caption: 'Held now' },
				cache
			]
		: [
				{
					label: 'Transactions',
					value: totals.commits + totals.rollbacks,
					format: 'compact',
					caption: `${totals.rollbacks} rolled back`
				},
				{
					label: 'Connection limit',
					value: totals.maxConnections || null,
					format: 'count',
					caption: `${totals.latestConnections ?? 0} open now`
				},
				cache
			];
	if (has.has('deadlocks'))
		stats.push({
			label: 'Deadlocks',
			value: totals.deadlocks,
			format: 'count',
			caption: totals.deadlocks > 0 ? 'Check slow queries' : 'None in this window'
		});
	else if (has.has('slowQueries'))
		stats.push({
			label: `Slow ${words.queries.toLowerCase()}`,
			value: totals.slowQueries,
			format: 'count',
			caption: totals.slowQueries > 0 ? 'In this window' : 'None in this window'
		});
	else
		stats.push({
			label: `${words.rows} written`,
			value: totals.rowsWritten,
			format: 'compact',
			caption: 'In this window'
		});
	return stats;
}
