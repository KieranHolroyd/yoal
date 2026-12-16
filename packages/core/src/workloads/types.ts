/** Row types and shared constants for the workload service and its modules. */
import type { workloadReplicas, workloads } from '@yoal/db';
import type { WorkloadReplica, WorkloadSpec, WorkloadStatus } from '@yoal/contracts';

export type WorkloadRow = typeof workloads.$inferSelect;
export type ReplicaRow = typeof workloadReplicas.$inferSelect;

/** One spread replica copy as the failover controller sees it (CLUSTERING §8.3). */
export interface ReplicaCopy {
	id: string;
	workloadId: string;
	projectId: string;
	orgId: string;
	projectSlug: string;
	nodeId: string;
	replicaIndex: number;
	status: string;
	/** HTTP copies move before workers (§8.3 step 3). */
	ingress: 'http' | 'none';
	updatedAt: number;
	/** A single-copy workload (the id is the workload's own) rather than one copy of a spread set. */
	single?: boolean;
	/**
	 * False when the copy must not be re-placed off a node that only went silent: a single worker
	 * could still be running there, and a second copy would do its work twice (§8.4). A drain
	 * moves it all the same, because the draining node is told to stop it first.
	 */
	autoFailover?: boolean;
}

/** Why a copy is where it is; recorded on the row and in the audit log. */
export type MoveReason = 'failover' | 'drain' | 'rebalance' | 'manual';

export const ACTIVE_STATUSES: WorkloadStatus[] = ['pending', 'starting', 'running'];

/** Seconds between a lease running out on a node and the fleet starting the worker elsewhere, at least. */
export const RUN_LEASE_MARGIN_SECONDS = 30;

export interface ResolvedWorkload {
	spec: WorkloadSpec;
	nodeId: string;
	upstream: string;
	activationVersion: string;
	/** Multi-node replica assignments when the feature flag is on (C4). */
	replicas?: WorkloadReplica[];
}
