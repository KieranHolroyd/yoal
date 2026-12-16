import type { ResourceFleetPoint, ResourceHistory, ResourcePoint } from '@yoal/core';

/**
 * Pure helpers over server resource history (D518), shared by the Resources page, the overview
 * trend sparklines and their server loads. Points are sparse (a bucket without a heartbeat is
 * absent); charts want one slot per bucket so a gap stays a gap.
 */

export interface Bucket {
	start: number;
	end: number;
}

/** Every bucket in `[from, to)`, aligned to the history's step. */
export function bucketsOf(history: Pick<ResourceHistory, 'from' | 'to' | 'step'>): Bucket[] {
	const out: Bucket[] = [];
	const first = Math.floor(history.from / history.step) * history.step;
	for (let start = first; start < history.to; start += history.step)
		out.push({ start, end: start + history.step });
	return out;
}

/** One value per bucket, null where no point landed or `pick` has nothing. */
export function dense<P extends ResourcePoint>(
	points: readonly P[],
	buckets: readonly Bucket[],
	pick: (point: P) => number | null
): Array<number | null> {
	const byStart = new Map(points.map((point) => [point.at, point]));
	return buckets.map((bucket) => {
		const point = byStart.get(bucket.start);
		if (!point) return null;
		const value = pick(point);
		return value === null || !Number.isFinite(value) ? null : value;
	});
}

export const percentOf = (used: number | null, total: number | null): number | null =>
	used !== null && total ? (used / total) * 100 : null;

export interface DiskForecast {
	/** Growth per day from a least-squares fit; negative when the disk is emptying. */
	bytesPerDay: number;
	/** Days until full at that rate, or null when it is not filling (or would take over 5 years). */
	daysToFull: number | null;
}

const DAY_MS = 86_400_000;

/**
 * Fit a line through disk use and project when it reaches the total. Needs at least three points
 * across two hours, so a fresh install or a 1 h window does not predict from noise.
 */
export function diskForecast(points: readonly ResourcePoint[]): DiskForecast | null {
	const rows = points.filter(
		(point): point is ResourcePoint & { diskUsedBytes: number } => point.diskUsedBytes !== null
	);
	if (rows.length < 3) return null;
	const span = rows[rows.length - 1]!.at - rows[0]!.at;
	if (span < 2 * 3_600_000) return null;
	const origin = rows[0]!.at;
	const n = rows.length;
	let sx = 0;
	let sy = 0;
	let sxx = 0;
	let sxy = 0;
	for (const row of rows) {
		const x = (row.at - origin) / DAY_MS;
		sx += x;
		sy += row.diskUsedBytes;
		sxx += x * x;
		sxy += x * row.diskUsedBytes;
	}
	const denominator = n * sxx - sx * sx;
	if (denominator === 0) return null;
	const slope = (n * sxy - sx * sy) / denominator;
	const last = rows[rows.length - 1]!;
	const total = last.diskTotalBytes;
	const free = total !== null ? total - last.diskUsedBytes : null;
	const days = slope > 0 && free !== null ? free / slope : null;
	return { bytesPerDay: slope, daysToFull: days !== null && days <= 5 * 365 ? days : null };
}

export interface RangeSummary {
	cpuAvg: number | null;
	cpuPeak: { value: number; at: number } | null;
	memoryAvgBytes: number | null;
	memoryPeak: { value: number; at: number } | null;
	memoryTotalBytes: number | null;
	loadAvg: number | null;
	loadPeak: { value: number; at: number } | null;
	diskFirstBytes: number | null;
	diskLastBytes: number | null;
	diskTotalBytes: number | null;
	forecast: DiskForecast | null;
}

/** Averages, peaks and disk growth over a range of points (one node's, or the fleet's). */
export function summariseRange(points: readonly ResourcePoint[]): RangeSummary {
	let cpu = 0;
	let memory = 0;
	let load = 0;
	let cpuPeak: RangeSummary['cpuPeak'] = null;
	let memoryPeak: RangeSummary['memoryPeak'] = null;
	let loadPeak: RangeSummary['loadPeak'] = null;
	for (const point of points) {
		cpu += point.cpuPercent;
		memory += point.memoryUsedBytes;
		load += point.load1;
		const cpuTop = point.cpuMaxPercent ?? point.cpuPercent;
		if (!cpuPeak || cpuTop > cpuPeak.value) cpuPeak = { value: cpuTop, at: point.at };
		const memoryTop = point.memoryMaxBytes ?? point.memoryUsedBytes;
		if (!memoryPeak || memoryTop > memoryPeak.value)
			memoryPeak = { value: memoryTop, at: point.at };
		const loadTop = point.load1Max ?? point.load1;
		if (!loadPeak || loadTop > loadPeak.value) loadPeak = { value: loadTop, at: point.at };
	}
	const n = points.length;
	const withDisk = points.filter((point) => point.diskUsedBytes !== null);
	const last = points[n - 1];
	return {
		cpuAvg: n ? cpu / n : null,
		cpuPeak,
		memoryAvgBytes: n ? memory / n : null,
		memoryPeak,
		memoryTotalBytes: last?.memoryTotalBytes ?? null,
		loadAvg: n ? load / n : null,
		loadPeak,
		diskFirstBytes: withDisk[0]?.diskUsedBytes ?? null,
		diskLastBytes: withDisk[withDisk.length - 1]?.diskUsedBytes ?? null,
		diskTotalBytes: withDisk[withDisk.length - 1]?.diskTotalBytes ?? null,
		forecast: diskForecast(points)
	};
}

/** The overview's last-hour sparklines: one value a minute for each headline figure. */
export interface ResourceTrend {
	cpu: Array<number | null>;
	memory: Array<number | null>;
	disk: Array<number | null>;
	load: Array<number | null>;
}

export function trendOf(history: ResourceHistory, cpus: number | null): ResourceTrend {
	const buckets = bucketsOf(history);
	const fleet: readonly ResourceFleetPoint[] = history.fleet;
	return {
		cpu: dense(fleet, buckets, (point) => point.cpuPercent),
		memory: dense(fleet, buckets, (point) =>
			percentOf(point.memoryUsedBytes, point.memoryTotalBytes)
		),
		disk: dense(fleet, buckets, (point) => percentOf(point.diskUsedBytes, point.diskTotalBytes)),
		load: dense(fleet, buckets, (point) => (cpus ? (point.load1 / cpus) * 100 : point.load1))
	};
}
