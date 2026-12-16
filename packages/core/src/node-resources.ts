import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { nodeResourceHistory } from '@yoal/db';
import type { Heartbeat, Principal } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ValidationError } from './errors.ts';

/** Minute buckets cover the dashboard's 1 h and 24 h ranges (D518). */
export const RESOURCE_MINUTE_KEEP_MS = 48 * 3_600_000;
/** Hour buckets cover 7 and 30 days, with room for a quarter's trend. */
export const RESOURCE_HOUR_KEEP_MS = 90 * 24 * 3_600_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export type ResourceInterval = '1m' | '1h';

/** One bucket of one node, or of the fleet. Averages over the bucket, with its peaks. */
export interface ResourcePoint {
	/** Bucket start, epoch ms. */
	at: number;
	cpuPercent: number;
	cpuMaxPercent: number | null;
	memoryUsedBytes: number;
	memoryMaxBytes: number | null;
	memoryTotalBytes: number | null;
	load1: number;
	load1Max: number | null;
	/** Last value seen in the bucket. */
	diskUsedBytes: number | null;
	diskTotalBytes: number | null;
}

export interface ResourceFleetPoint extends ResourcePoint {
	/** Nodes that reported in this bucket. */
	nodes: number;
}

export interface NodeResourceSeries {
	nodeId: string;
	name: string;
	status: string;
	/** Logical CPUs from the hardware report, for weighting and load per CPU. */
	cpus: number | null;
	points: ResourcePoint[];
}

export interface ResourceHistory {
	from: number;
	to: number;
	interval: ResourceInterval;
	/** Bucket width in ms (60 000 or 3 600 000). */
	step: number;
	nodes: NodeResourceSeries[];
	/** Every node summed per bucket; CPU is weighted by logical CPUs when all nodes report them. */
	fleet: ResourceFleetPoint[];
}

type Stats = NonNullable<Heartbeat['stats']>;
type Row = typeof nodeResourceHistory.$inferSelect;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Server resource history (D518). Every heartbeat folds its `stats` into the node's current minute
 * and hour buckets, so the dashboard can chart CPU, memory, load and disk without another store.
 * Two upserts per node every ~10 s; the maintenance sweep trims both tiers.
 */
export class NodeResourceHistoryService {
	constructor(private readonly ctx: CoreContext) {}

	/** Fold one heartbeat into its buckets. A stats blob without CPU and memory is skipped. */
	record(nodeId: string, stats: Stats | undefined, now = this.ctx.now()): void {
		if (!stats || !finite(stats.cpuPercent) || !finite(stats.memoryBytes)) return;
		const cpu = stats.cpuPercent;
		const memory = stats.memoryBytes;
		const load = finite(stats.load1) ? stats.load1 : 0;
		const memoryTotal = finite(stats.memoryTotalBytes) && stats.memoryTotalBytes > 0 ? stats.memoryTotalBytes : null;
		const diskUsed = finite(stats.diskUsedBytes) ? stats.diskUsedBytes : null;
		const diskTotal = finite(stats.diskTotalBytes) && stats.diskTotalBytes > 0 ? stats.diskTotalBytes : null;
		for (const [resolution, step] of [
			['m', MINUTE_MS],
			['h', HOUR_MS],
		] as const) {
			const at = Math.floor(now / step) * step;
			this.ctx.db
				.insert(nodeResourceHistory)
				.values({
					nodeId,
					resolution,
					at,
					samples: 1,
					cpuSum: cpu,
					cpuMax: cpu,
					memorySum: memory,
					memoryMax: memory,
					memoryTotalBytes: memoryTotal,
					loadSum: load,
					loadMax: load,
					diskUsedBytes: diskUsed,
					diskTotalBytes: diskTotal,
				})
				.onConflictDoUpdate({
					target: [nodeResourceHistory.nodeId, nodeResourceHistory.resolution, nodeResourceHistory.at],
					set: {
						samples: sql`${nodeResourceHistory.samples} + 1`,
						cpuSum: sql`${nodeResourceHistory.cpuSum} + ${cpu}`,
						cpuMax: sql`max(coalesce(${nodeResourceHistory.cpuMax}, 0), ${cpu})`,
						memorySum: sql`${nodeResourceHistory.memorySum} + ${memory}`,
						memoryMax: sql`max(coalesce(${nodeResourceHistory.memoryMax}, 0), ${memory})`,
						memoryTotalBytes: memoryTotal ?? sql`${nodeResourceHistory.memoryTotalBytes}`,
						loadSum: sql`${nodeResourceHistory.loadSum} + ${load}`,
						loadMax: sql`max(coalesce(${nodeResourceHistory.loadMax}, 0), ${load})`,
						diskUsedBytes: diskUsed ?? sql`${nodeResourceHistory.diskUsedBytes}`,
						diskTotalBytes: diskTotal ?? sql`${nodeResourceHistory.diskTotalBytes}`,
					},
				})
				.run();
		}
	}

	/** Drop buckets older than each tier keeps. Returns the rows removed. */
	prune(now = this.ctx.now()): number {
		const sweep = (resolution: 'm' | 'h', keep: number) =>
			this.ctx.sqlite.run('DELETE FROM node_resource_history WHERE resolution = ? AND at < ?', [resolution, now - keep])
				.changes;
		return sweep('m', RESOURCE_MINUTE_KEEP_MS) + sweep('h', RESOURCE_HOUR_KEEP_MS);
	}

	/** A removed node takes its history with it. */
	forgetNode(nodeId: string): void {
		this.ctx.db.delete(nodeResourceHistory).where(eq(nodeResourceHistory.nodeId, nodeId)).run();
	}

	/**
	 * Per-node and fleet series for `[from, to)`, platform admins only (the same gate as the node
	 * list). `interval` picks the tier: `1m` reads minute buckets, `1h` hour buckets. Buckets
	 * without a heartbeat are absent; callers draw them as gaps.
	 */
	history(
		principal: Principal,
		input: { from: number; to: number; interval: ResourceInterval; nodeIds?: readonly string[] },
	): ResourceHistory {
		const nodes = this.ctx.nodes.list(principal);
		const { from, to, interval } = input;
		if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
			throw new ValidationError('The range must end after it starts.');
		const step = interval === '1h' ? HOUR_MS : MINUTE_MS;
		const keep = interval === '1h' ? RESOURCE_HOUR_KEEP_MS : RESOURCE_MINUTE_KEEP_MS;
		// One more bucket than the tier keeps is the most a range can usefully cover.
		if (to - from > keep + step)
			throw new ValidationError(
				interval === '1h' ? 'Hourly history goes back 90 days.' : 'Minute history goes back 48 hours; use hourly buckets.',
			);
		const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : null;
		const listed = nodes.filter((node) => !wanted || wanted.has(node.id));
		const ids = listed.map((node) => node.id);
		const rows: Row[] = ids.length
			? this.ctx.db
					.select()
					.from(nodeResourceHistory)
					.where(
						and(
							eq(nodeResourceHistory.resolution, interval === '1h' ? 'h' : 'm'),
							gte(nodeResourceHistory.at, Math.floor(from / step) * step),
							lt(nodeResourceHistory.at, to),
							inArray(nodeResourceHistory.nodeId, ids),
						),
					)
					.orderBy(asc(nodeResourceHistory.at))
					.all()
			: [];

		const byNode = new Map<string, ResourcePoint[]>();
		for (const row of rows) {
			const points = byNode.get(row.nodeId) ?? [];
			points.push(toPoint(row));
			byNode.set(row.nodeId, points);
		}
		const series: NodeResourceSeries[] = listed
			.map((node) => ({
				nodeId: node.id,
				name: node.name,
				status: node.status,
				cpus: node.hardware?.threads ?? node.hardware?.cores ?? null,
				points: byNode.get(node.id) ?? [],
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
		return { from, to, interval, step, nodes: series, fleet: fleetSeries(series) };
	}
}

function toPoint(row: Row): ResourcePoint {
	const samples = Math.max(1, row.samples);
	return {
		at: row.at,
		cpuPercent: row.cpuSum / samples,
		cpuMaxPercent: row.cpuMax,
		memoryUsedBytes: row.memorySum / samples,
		memoryMaxBytes: row.memoryMax,
		memoryTotalBytes: row.memoryTotalBytes,
		load1: row.loadSum / samples,
		load1Max: row.loadMax,
		diskUsedBytes: row.diskUsedBytes,
		diskTotalBytes: row.diskTotalBytes,
	};
}

const addNullable = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);
const maxNullable = (a: number | null, b: number | null) => (b === null ? a : a === null ? b : Math.max(a, b));

/**
 * Sum the nodes bucket by bucket. CPU is weighted by logical CPUs so a busy 2-core box does not
 * read the same as a busy 32-core one (unweighted when any node lacks a hardware report). The
 * fleet peak is the busiest node's peak, not a sum of peaks that never coincided.
 */
export function fleetSeries(series: readonly NodeResourceSeries[]): ResourceFleetPoint[] {
	const weighted = series.length > 0 && series.every((node) => node.cpus !== null && node.cpus > 0);
	const buckets = new Map<number, { point: ResourceFleetPoint; weight: number; cpuWeighted: number }>();
	for (const node of series) {
		const weight = weighted ? node.cpus! : 1;
		for (const point of node.points) {
			let bucket = buckets.get(point.at);
			if (!bucket) {
				bucket = {
					weight: 0,
					cpuWeighted: 0,
					point: {
						at: point.at,
						nodes: 0,
						cpuPercent: 0,
						cpuMaxPercent: null,
						memoryUsedBytes: 0,
						memoryMaxBytes: null,
						memoryTotalBytes: null,
						load1: 0,
						load1Max: null,
						diskUsedBytes: null,
						diskTotalBytes: null,
					},
				};
				buckets.set(point.at, bucket);
			}
			const fleet = bucket.point;
			fleet.nodes += 1;
			bucket.weight += weight;
			bucket.cpuWeighted += point.cpuPercent * weight;
			fleet.cpuMaxPercent = maxNullable(fleet.cpuMaxPercent, point.cpuMaxPercent);
			fleet.memoryUsedBytes += point.memoryUsedBytes;
			fleet.memoryMaxBytes = addNullable(fleet.memoryMaxBytes, point.memoryMaxBytes);
			fleet.memoryTotalBytes = addNullable(fleet.memoryTotalBytes, point.memoryTotalBytes);
			fleet.load1 += point.load1;
			fleet.load1Max = addNullable(fleet.load1Max, point.load1Max);
			fleet.diskUsedBytes = addNullable(fleet.diskUsedBytes, point.diskUsedBytes);
			fleet.diskTotalBytes = addNullable(fleet.diskTotalBytes, point.diskTotalBytes);
		}
	}
	return [...buckets.values()]
		.map(({ point, weight, cpuWeighted }) => ({ ...point, cpuPercent: weight > 0 ? cpuWeighted / weight : 0 }))
		.sort((a, b) => a.at - b.at);
}
