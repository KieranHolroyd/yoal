import type {
	PoolBenchView,
	PoolMemberRole,
	PoolNetwork,
	PoolOverview,
	PoolReplicationMode,
	PoolState,
	PoolStatus,
	PoolView,
	StorageTier
} from '@yoal/contracts';

/** Presentation helpers for the disk pools card (docs/POOLFS.md §7, D268). */

export type Candidate = PoolOverview['candidates'][number];

/** A disk the dialog can offer, from the candidates or from the pool being edited. */
export interface PoolDiskOption {
	id: string;
	name: string;
	tier: StorageTier;
	sizeBytes: number | null;
	freeBytes: number | null;
}

/** One member row in the create / edit dialog. */
export interface MemberDraft {
	key: number;
	nodeId: string;
	role: PoolMemberRole;
	mode: PoolReplicationMode;
	network: PoolNetwork;
	diskIds: string[];
}

export const tierTone: Record<StorageTier, 'success' | 'info'> = { fast: 'success', bulk: 'info' };

export const stateBadge: Record<
	PoolState,
	{ label: string; tone: 'info' | 'success' | 'warning' | 'danger' | 'neutral' }
> = {
	pending: { label: 'Starting…', tone: 'info' },
	ready: { label: 'Ready', tone: 'success' },
	degraded: { label: 'Degraded', tone: 'warning' },
	failed: { label: 'Failed', tone: 'danger' },
	removing: { label: 'Removing…', tone: 'neutral' }
};

export const roleBadge: Record<PoolMemberRole, { label: string; tone: 'brand' | 'info' | 'neutral' }> = {
	primary: { label: 'primary', tone: 'brand' },
	replica: { label: 'replica', tone: 'info' },
	witness: { label: 'witness', tone: 'neutral' }
};

export const daemonStateTone: Record<
	PoolStatus['state'],
	'info' | 'success' | 'neutral' | 'danger'
> = {
	starting: 'info',
	running: 'success',
	stopped: 'neutral',
	failed: 'danger'
};

export const modeHint: Record<PoolReplicationMode, string> = {
	sync: 'every write waits for it',
	async: 'may be behind'
};

/** A member that has not reported for this long is shown as silent (matches PoolService). */
export const STALE_MS = 2 * 60_000;

export function benchActive(bench: PoolBenchView): boolean {
	return bench.status === 'queued' || bench.status === 'running';
}

/** Anything the page should poll for: a starting pool or a speed test in flight. */
export function poolsBusy(pools: PoolView[]): boolean {
	return pools.some((pool) => pool.state === 'pending' || pool.state === 'removing' || pool.benches.some(benchActive));
}

export function usedPercent(disk: { sizeBytes: number | null; freeBytes: number | null }): number {
	if (!disk.sizeBytes || disk.freeBytes === null) return 0;
	return Math.max(0, Math.min(100, Math.round(((disk.sizeBytes - disk.freeBytes) / disk.sizeBytes) * 100)));
}

export function mbps(value: number | null): string {
	return value === null ? '—' : `${Math.round(value).toLocaleString('en-GB')} MB/s`;
}

export function iops(value: number | null): string {
	if (value === null) return '—';
	return value >= 10_000 ? `${Math.round(value / 1000)}k` : Math.round(value).toLocaleString('en-GB');
}

export function ms(value: number | null): string {
	if (value === null) return '—';
	return value >= 10 ? `${Math.round(value)} ms` : `${value.toFixed(2)} ms`;
}

export function gbps(value: number | null): string {
	return value === null ? '—' : `${value.toFixed(value >= 10 ? 1 : 2)} Gbit/s`;
}

/** The member list the service takes (`poolMemberInputSchema`), with disk ids in a stable order. */
export function membersInput(rows: MemberDraft[]) {
	return rows.map((row) => ({
		nodeId: row.nodeId,
		role: row.role,
		mode: row.role === 'replica' ? row.mode : 'async',
		network: row.network,
		diskIds: row.role === 'witness' ? [] : [...row.diskIds].sort()
	}));
}

/**
 * The rule hints shown inline in the dialog. The service enforces the same rules; these only say
 * up front what it would refuse (sync and `private` need a shared named private network) and
 * what it would allow but is unwise (two storage nodes and no witness).
 */
export function memberHints(rows: MemberDraft[], candidates: Candidate[]): string[] {
	const byId = new Map(candidates.map((candidate) => [candidate.nodeId, candidate]));
	const chosen = rows.filter((row) => row.nodeId && byId.has(row.nodeId));
	const hints: string[] = [];
	const primary = chosen.find((row) => row.role === 'primary');
	const primaryNode = primary ? byId.get(primary.nodeId) : undefined;
	for (const row of chosen) {
		if (row.role !== 'replica' || row.mode !== 'sync' || !primaryNode) continue;
		const node = byId.get(row.nodeId)!;
		if (!node.privateNetwork || node.privateNetwork !== primaryNode.privateNetwork)
			hints.push(
				`Sync needs ${node.nodeName} and ${primaryNode.nodeName} on the same named private network: every write waits for the replica. Use async, or name their shared network on both nodes.`
			);
	}
	if (chosen.length > 1 && chosen.some((row) => row.network === 'private')) {
		const networks = new Set(chosen.map((row) => byId.get(row.nodeId)!.privateNetwork));
		const [only] = [...networks];
		if (networks.size !== 1 || !only)
			hints.push(
				'The private network only works if every member names the same private network. Pick overlay for the members that do not share one.'
			);
	}
	const storage = chosen.filter((row) => row.role !== 'witness').length;
	if (storage === 2 && !chosen.some((row) => row.role === 'witness'))
		hints.push(
			'A pool on two nodes should have a witness. Without one, losing either node stops writes, because neither can win the lease alone.'
		);
	return hints;
}
