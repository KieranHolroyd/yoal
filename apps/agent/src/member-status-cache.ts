/**
 * One Postgres member probe per member per pass (HA-FAST H42, D305).
 *
 * The W11 member machine probes every member on this node every 2 s and the heartbeat used to probe
 * each one again every 10 s. The machine keeps probing fresh (its stream-down debounce must see the
 * real state); the heartbeat reuses the machine's result when it is recent and only probes itself
 * when it is not. Concurrent probes of the same workload share one helper call, so two callers can
 * never stack execs on one container.
 */
export interface MemberStatus {
	inRecovery: boolean;
	lsn: string | null;
	streaming: boolean;
	readOnly: boolean;
}

export interface MemberStatusCacheOptions {
	/** How old a cached status may be for `recent()`. */
	maxAgeMs?: number;
	/** Monotonic clock. */
	now?: () => number;
}

export class MemberStatusCache {
	private readonly probe: (workloadId: string) => Promise<MemberStatus>;
	private readonly maxAgeMs: number;
	private readonly now: () => number;
	private readonly cached = new Map<string, { status: MemberStatus; at: number }>();
	private readonly inFlight = new Map<string, Promise<MemberStatus>>();

	constructor(probe: (workloadId: string) => Promise<MemberStatus>, options: MemberStatusCacheOptions = {}) {
		this.probe = probe;
		this.maxAgeMs = options.maxAgeMs ?? 5_000;
		this.now = options.now ?? (() => performance.now());
	}

	/** Always a new probe (shared with one already running for the same workload). */
	fresh(workloadId: string): Promise<MemberStatus> {
		const running = this.inFlight.get(workloadId);
		if (running) return running;
		const started = this.probe(workloadId).then(
			(status) => {
				this.cached.set(workloadId, { status, at: this.now() });
				return status;
			},
			(error: unknown) => {
				// A failed probe is not evidence of anything; do not serve an older success instead.
				this.cached.delete(workloadId);
				throw error;
			},
		);
		const tracked = started.finally(() => {
			if (this.inFlight.get(workloadId) === tracked) this.inFlight.delete(workloadId);
		});
		this.inFlight.set(workloadId, tracked);
		return tracked;
	}

	/** A status at most `maxAgeMs` old, probing only when there is none. For reports, never decisions. */
	recent(workloadId: string): Promise<MemberStatus> {
		const hit = this.cached.get(workloadId);
		if (hit && this.now() - hit.at <= this.maxAgeMs) return Promise.resolve(hit.status);
		return this.fresh(workloadId);
	}

	/** Drop entries for workloads no longer on this node. */
	retain(workloadIds: Iterable<string>): void {
		const keep = new Set(workloadIds);
		for (const id of [...this.cached.keys()]) if (!keep.has(id)) this.cached.delete(id);
	}
}
