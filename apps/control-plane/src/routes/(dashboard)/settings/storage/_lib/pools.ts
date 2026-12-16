import type {
	PoolBenchView,
	PoolMemberRole,
	PoolMemberView,
	PoolNetwork,
	PoolOverview,
	PoolReplicationMode,
	PoolState,
	PoolStatus,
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

// ------------------------------------------------------------------ pool health (D478)

export type PoolHealthState = 'healthy' | 'degraded' | 'rebuilding' | 'draining';

export interface PoolHealthReason {
	/** The member the reason is about; the header links to it. */
	nodeId: string;
	nodeName: string;
	state: Exclude<PoolHealthState, 'healthy'>;
	text: string;
}

export interface PoolHealth {
	state: PoolHealthState;
	reasons: PoolHealthReason[];
}

/** The DOM id of a member row, so a health reason can link to it. */
export function poolMemberAnchor(poolId: string, nodeId: string): string {
	return `pool-${poolId}-member-${nodeId}`;
}

export const poolHealthBadge: Record<PoolHealthState, { label: string; tone: 'success' | 'warning' | 'info' | 'neutral' }> = {
	healthy: { label: 'Healthy', tone: 'success' },
	degraded: { label: 'Degraded', tone: 'warning' },
	rebuilding: { label: 'Rebuilding', tone: 'info' },
	draining: { label: 'Draining', tone: 'neutral' }
};

const healthRank: Record<PoolHealthState, number> = { healthy: 0, draining: 1, rebuilding: 2, degraded: 3 };

/**
 * One line for the whole pool, from what each member last reported: degraded (a member silent,
 * failed, fenced, or a sync replica demoted) outranks rebuilding (a replica resyncing from the
 * primary), which outranks draining (a disk leaving). Every reason names its member.
 */
export function poolHealth(
	members: Array<Pick<PoolMemberView, 'nodeId' | 'nodeName' | 'role' | 'disks' | 'status' | 'statusAt'>>,
	nodeName: (id: string) => string,
	now: number = Date.now()
): PoolHealth {
	const reasons: PoolHealthReason[] = [];
	const add = (member: { nodeId: string; nodeName: string }, state: PoolHealthReason['state'], text: string) =>
		reasons.push({ nodeId: member.nodeId, nodeName: member.nodeName, state, text });
	for (const member of members) {
		const status = member.status;
		const silent = member.statusAt === null || now - new Date(member.statusAt).getTime() > STALE_MS;
		if (!status) add(member, 'degraded', 'has not reported yet');
		else if (silent) add(member, 'degraded', 'has not reported for over 2 minutes');
		else if (status.state !== 'running') add(member, 'degraded', `daemon is ${status.state}${status.error ? `: ${status.error}` : ''}`);
		else if (status.role === 'fenced') add(member, 'degraded', 'is fenced and refuses writes');
		if (status && !silent) {
			for (const id of status.degraded)
				add(
					members.find((other) => other.nodeId === id) ?? { nodeId: id, nodeName: nodeName(id) },
					'degraded',
					'fell behind and replicates asynchronously'
				);
			if (status.resync) {
				const left =
					status.resync.entriesRemaining !== null
						? `, ${status.resync.entriesRemaining.toLocaleString('en-GB')} entries left`
						: '';
				add(member, 'rebuilding', `is rebuilding from the primary${left}`);
			}
		}
		const draining = member.disks.filter((disk) => disk.draining && !disk.drain?.done);
		if (draining.length > 0)
			add(member, 'draining', `is draining ${draining.map((disk) => disk.name).join(', ')}`);
	}
	const state = reasons.reduce<PoolHealthState>(
		(worst, reason) => (healthRank[reason.state] > healthRank[worst] ? reason.state : worst),
		'healthy'
	);
	reasons.sort((a, b) => healthRank[b.state] - healthRank[a.state]);
	return { state, reasons };
}
