import type { NodeCapacityView } from '@yoal/contracts';

/** A 0–100 share, or null when the total is unknown or zero. */
export function percent(used: number | null | undefined, total: number | null | undefined): number | null {
	if (used === null || used === undefined || !total || total <= 0) return null;
	return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

/** Disk used on a node, from what it last reported; null before the first heartbeat. */
export function diskUsedBytes(node: Pick<NodeCapacityView, 'diskTotalBytes' | 'diskFreeBytes'>): number | null {
	if (node.diskTotalBytes === null || node.diskFreeBytes === null) return null;
	return Math.max(0, node.diskTotalBytes - node.diskFreeBytes);
}

/** "1.5 cores" from millicores. */
export function cores(millis: number | null | undefined): string {
	if (millis === null || millis === undefined) return '—';
	const value = millis / 1000;
	return `${Number.isInteger(value) ? value : value.toFixed(1)} ${value === 1 ? 'core' : 'cores'}`;
}

/** "512 MB" or "1.5 GB" from megabytes. */
export function megabytes(mb: number): string {
	return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}

/** Bar tone: past 90% is a warning, past 100% (overcommitted) is danger. */
export function barTone(value: number | null): string {
	if (value === null) return 'bg-muted-foreground/40';
	if (value >= 100) return 'bg-destructive';
	if (value >= 90) return 'bg-warning';
	return 'bg-info';
}
