import {
	WORKLOAD_IDENTITY_AUDIENCE,
	type ImagePrePull,
	type UpstreamCounter,
	type ScalingMode,
	type GithubRunnerPoolView,
	type NodeCapacityView,
	type CapacityOverviewView,
	type Principal,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadIdentityResponse,
	type WorkloadSpec,
	type WorkloadSpecInput,
	type WorkloadStatus,
	type WorkloadVariables,
	type WorkloadView,
	type EnvScope,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import type { PlacementCandidate } from './placement.ts';
import type { BalanceNode, BalanceUnit } from './rebalance.ts';
import type { ProjectRow } from './projects.ts';
import { PlacementRefusalLog } from './placement-refusals.ts';
import type { WorkloadRow, ReplicaCopy, MoveReason, ResolvedWorkload } from './workloads/types.ts';
import type { UpstreamCounterWindow } from './workloads/rollouts.ts';
import { workloadActivation, releaseActivation, activationFor, identityFor } from './workloads/activation.ts';
import { attachmentNode } from './workloads/attachments.ts';
import { scalingMode } from './workloads/candidates.ts';
import { capacity, capacityInternal, capacityOverview, candidates } from './workloads/capacity.ts';
import { setSpec, setVariables, refreshLiveEnv, remove } from './workloads/configure.ts';
import { reconcileEndpoints } from './workloads/copies.ts';
import { plan, syncDeployment, record } from './workloads/deploy.ts';
import { desiredForNode, imagePrePullsForNode } from './workloads/desired.ts';
import { applyHeartbeat } from './workloads/heartbeat.ts';
import {
	replicaCopies,
	moveBlocker,
	runLeaseSeconds,
	planReplicaMove,
	moveReplica,
	rollbackMove,
	runsOnNode,
	balanceSnapshot,
} from './workloads/moves.ts';
import { edgeNodeId } from './workloads/nodes.ts';
import { recordUpstreamCounters, rolloutTick, resumeRollout } from './workloads/rollouts.ts';
import { scaleCopies, scaleCapacity } from './workloads/scaling.ts';
import {
	projectSpec,
	defaultSpec,
	specOf,
	withEnvScope,
	liveEnvScope,
	assertEnvResolvable,
	runnerPool,
	view,
} from './workloads/spec.ts';

export type { MoveReason, ReplicaCopy, ReplicaRow, ResolvedWorkload, WorkloadRow } from './workloads/types.ts';
export { RUN_LEASE_MARGIN_SECONDS } from './workloads/types.ts';
export {
	activationVersion,
	aggregateReplicaReports,
	composeCpus,
	composeMemoryMb,
	desiredImage,
	primaryComposeRoute,
	reservedMemoryMb,
	upstreamFor,
	withEngineCommand,
} from './workloads/pure.ts';

/**
 * Tier 2/3 runtime state (DESIGN §3.4). Placement is resolved once per deploy, admission is
 * checked against the target node's `yoal-workloads.slice` budget, and the agent receives only
 * public spec fields plus secret *references*. Values are fetched at activation time.
 */
export class WorkloadService {
	/**
	 * The edge's per-upstream counter windows, as heartbeat reports deliver them (HA-PLAN H25
	 * "Canary"). Kept in memory on purpose: a window is only read by the judge at the moment it
	 * runs, a lost window makes the judge wait for the next heartbeat, and the counters never
	 * leave the control plane (H28: the canary does not depend on ClickHouse).
	 */
	private readonly upstreamCounters: UpstreamCounterWindow[] = [];

	/**
	 * Recent placement refusals for the Capacity page (D473). In memory, like the counters above:
	 * a recent-history aid, empty after a restart.
	 */
	readonly placementRefusals = new PlacementRefusalLog();

	constructor(private readonly ctx: CoreContext) {}

	/** Load the project's configured spec; `runtime` projects must have one. */
	projectSpec(project: ProjectRow): WorkloadSpec | null {
		return projectSpec(this.ctx, project);
	}

	defaultSpec(project: ProjectRow): WorkloadSpec {
		return defaultSpec(this.ctx, project);
	}

	/** The spec a deployed workload runs now (as opposed to `projectSpec`, which the next deploy uses). */
	liveSpec(project: ProjectRow, row: WorkloadRow): WorkloadSpec {
		return specOf(this.ctx, project, row);
	}

	plan(
		principal: Principal,
		project: ProjectRow,
		input?: Partial<WorkloadSpec>,
		/** D384: whose variable overrides the deployment gets; absent = the base (production). */
		options: { envScope?: EnvScope } = {},
	): ResolvedWorkload {
		return plan(this.ctx, this.placementRefusals, principal, project, input, options);
	}

	/** Persist the project-level spec (validated); placement is still resolved at deploy time. */
	setSpec(principal: Principal, project: ProjectRow, input: WorkloadSpecInput, options: { live?: boolean } = {}): WorkloadView | null {
		return setSpec(this.ctx, principal, project, input, options);
	}

	/**
	 * Replace a project's environment in one step: write any new secret values as project secrets,
	 * then save the plain env and references into the spec. Everything is validated before the
	 * first write, so a refused save creates no secret versions. A running workload restarts with
	 * the result on its next reconcile.
	 */
	async setVariables(principal: Principal, project: ProjectRow, input: WorkloadVariables): Promise<WorkloadView | null> {
		return setVariables(this.ctx, principal, project, input);
	}

	/**
	 * D384: `spec` with the variable overrides of `scope` applied. Functions keep the base: their
	 * secret references back bindings (FN8), so overrides are refused for them.
	 */
	withEnvScope(project: ProjectRow, spec: WorkloadSpec, scope: EnvScope): WorkloadSpec {
		return withEnvScope(this.ctx, project, spec, scope);
	}

	/** The scope whose overrides the running deployment was created with; older rows read as the base. */
	liveEnvScope(row: Pick<WorkloadRow, 'deploymentId'>): EnvScope {
		return liveEnvScope(this.ctx, row);
	}

	/**
	 * D384: after a scope's overrides change, a running app deployed to that scope restarts with the
	 * new variables on its next reconcile, exactly as a save of the base variables does. Only env and
	 * secret references are replaced; the rest of the live spec stays.
	 */
	refreshLiveEnv(project: ProjectRow, scope: EnvScope): boolean {
		return refreshLiveEnv(this.ctx, project, scope);
	}

	/** `assertEnvResolvable` for callers outside this service (environment overrides, D384). */
	checkEnvResolvable(project: ProjectRow, spec: WorkloadSpec, pending: Set<string> = new Set()): void {
		assertEnvResolvable(this.ctx, project, spec, pending);
	}

	/** Re-point the workload at an existing deployment (promote/rollback); placement is preserved. */
	syncDeployment(project: ProjectRow, deploymentId: string, options: { auto?: boolean; holdCopies?: boolean } = {}): void {
		syncDeployment(this.ctx, project, deploymentId, options);
	}

	/** Record the resolved workload for a new deployment (called from DeploymentService). */
	record(
		project: ProjectRow,
		deploymentId: string,
		resolved: ResolvedWorkload,
		/** `auto` marks an automatic rollback: its own failure pauses instead of rolling back again. */
		options: { keepSpread?: boolean; auto?: boolean; holdCopies?: boolean } = {},
	): void {
		record(this.ctx, project, deploymentId, resolved, options);
	}

	/**
	 * How this app's copies may be placed (SCALING §2), and what stops it being placed more freely.
	 * `spread` and `stack` put copies on several nodes; `node` keeps them all on the app's one node;
	 * `single` means one copy only.
	 */
	scalingMode(project: ProjectRow, spec: WorkloadSpec, workload: WorkloadRow | null): { mode: ScalingMode; blocker: string | null } {
		return scalingMode(this.ctx, project, spec, workload);
	}

	view(project: ProjectRow): WorkloadView | null {
		return view(this.ctx, project);
	}

	get(principal: Principal, project: ProjectRow): WorkloadView | null {
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		return view(this.ctx, project);
	}

	remove(principal: Principal, project: ProjectRow): void {
		remove(this.ctx, principal, project);
	}

	capacity(principal: Principal): NodeCapacityView[] {
		return capacity(this.ctx, principal);
	}

	capacityInternal(): NodeCapacityView[] {
		return capacityInternal(this.ctx);
	}

	/**
	 * The read-only Capacity page (D473): each node's and the fleet's memory, disk and CPU, the
	 * largest holders, and recent placement refusals. Platform viewers only.
	 */
	capacityOverview(principal: Principal, options: { consumers?: number; perNode?: number; refusals?: number } = {}): CapacityOverviewView {
		return capacityOverview(this.ctx, this.placementRefusals, principal, options);
	}

	/** Desired state for one node, including only public spec fields and secret references. */
	desiredForNode(nodeId: string): WorkloadDesired[] {
		return desiredForNode(this.ctx, nodeId);
	}

	/**
	 * Container images this node should pull now, so a rollout or a failover onto it does not wait
	 * for the pull (HA-PLAN H25 "image pre-pull"). Only the new release's image, and only for a node
	 * that holds a copy of the app or could take one while the app is rolling; nothing runs and no
	 * credentials are carried here (the agent pulls under the app's own registry identity).
	 */
	imagePrePullsForNode(nodeId: string): ImagePrePull[] {
		return imagePrePullsForNode(this.ctx, nodeId);
	}

	/**
	 * Everything the failover controller may re-place (docs/CLUSTERING.md §8.3, §3.10): each copy
	 * of a spread set, and each single-copy workload once the fleet has somewhere else to put it.
	 * A one-node install returns no single copies, so draining its only node stays what it was.
	 */
	replicaCopies(): ReplicaCopy[] {
		return replicaCopies(this.ctx);
	}

	/**
	 * Why a single-copy workload cannot leave its node, or null when it can. Every reason is data
	 * or an address that lives on that node; nothing here is a preference.
	 */
	moveBlocker(
		project: ProjectRow,
		workload: WorkloadRow,
		spec: WorkloadSpec = specOf(this.ctx, project, workload),
		/** A move that carries the app volumes along (SCALING §7) asks about everything else. */
		options: { ignoreVolumes?: boolean } = {},
	): string | null {
		return moveBlocker(this.ctx, project, workload, spec, options);
	}

	/**
	 * The run lease a single-copy worker carries, in seconds, or null when it has none (§8.4). A
	 * lease is what lets a lone worker be started on another node after its own went silent: the
	 * node stops it by itself once it has been out of contact for the TTL, and the fleet only
	 * restarts it after the failover grace, which must leave that node time to do so. It is opt-in
	 * (`scheduling.workerRunLeases`), because the same rule stops the worker when the control plane
	 * itself is unreachable for that long.
	 */
	runLeaseSeconds(project: ProjectRow, workload: WorkloadRow, spec: WorkloadSpec): number | null {
		return runLeaseSeconds(this.ctx, project, workload, spec);
	}

	/**
	 * Admission for moving one copy (§8.2 steps 1–4): an online compute node with room, not one
	 * that already holds a copy of this workload (nor its zone under `spread: zone`), and not in
	 * `exclude` (the controller's flapping and rate-limit filter). `to` asks for one node. Writes
	 * nothing. The id is a `workload_replicas` row or, for a single copy, the workload itself.
	 */
	planReplicaMove(
		copyId: string,
		exclude: ReadonlySet<string> = new Set(),
		to?: string,
		options: { ignoreVolumes?: boolean } = {},
	): { ok: true; nodeId: string; nodeName: string } | { ok: false; message: string } {
		return planReplicaMove(this.ctx, copyId, exclude, to, options);
	}

	/**
	 * Re-place one copy (§8.3 step 6): the row keeps its index, records why it moved and goes
	 * `pending` until the new node reports it. Desired state for both nodes and the ingress
	 * upstreams follow from the bump. The caller (the failover controller) holds the lease.
	 */
	moveReplica(copyId: string, nodeId: string, reason: MoveReason): void {
		moveReplica(this.ctx, copyId, nodeId, reason);
	}

	/**
	 * Undo a surge move that never came up: the old node still runs its copy, so the workload
	 * goes back to it and the new node is told to stop. Returns false when there was no surge
	 * to undo (a stop/start move has nothing to fall back to).
	 */
	rollbackMove(copyId: string): boolean {
		return rollbackMove(this.ctx, copyId);
	}

	/** A move with data switched the workload's node: bring each node's service endpoints in step. */
	afterRelocation(projectId: string, fromNodeId: string): void {
		reconcileEndpoints(this.ctx, projectId, [fromNodeId]);
	}

	/** Does this node run (or still run, mid-move) the given copy of the workload? */
	runsOnNode(row: Pick<WorkloadRow, 'id' | 'nodeId' | 'movingFromNodeId'>, replica: number, nodeId: string): boolean {
		return runsOnNode(this.ctx, row, replica, nodeId);
	}

	/**
	 * The fleet as the rebalance planner sees it (§3.10): each node's ceiling and reservations, and
	 * every copy with the reason it must stay, if any.
	 */
	balanceSnapshot(exclude: ReadonlySet<string> = new Set()): { nodes: BalanceNode[]; units: BalanceUnit[] } {
		return balanceSnapshot(this.ctx, exclude);
	}

	/**
	 * Decrypted values for one workload. The node token must own the workload's node; the payload
	 * is never cached on disk by the agent.
	 */
	activation(nodeId: string, desiredId: string): WorkloadActivation {
		return workloadActivation(this.ctx, nodeId, desiredId);
	}

	/**
	 * The activation a release-command run gets (HA-PLAN H25): the new release's environment and
	 * secrets, as a copy of that release would get them on this node. The node holds the run lease,
	 * not necessarily a workload copy of its own, so this does not assert copy placement; the
	 * scheduler only serves a run to the node it leased it to.
	 */
	releaseActivation(nodeId: string, workloadId: string, releaseId: string): WorkloadActivation {
		return releaseActivation(this.ctx, nodeId, workloadId, releaseId);
	}

	/**
	 * The activation the agent endpoint serves. A runner replica additionally gets a fresh,
	 * single-use JIT config on every call (D91): the agent only asks again after the replica's
	 * container exited, so each job runs on a newly registered runner.
	 */
	async activationFor(nodeId: string, desiredId: string): Promise<WorkloadActivation> {
		return activationFor(this.ctx, nodeId, desiredId);
	}

	/**
	 * Mint a token for one workload on this node, for the agent's metadata endpoint. The node token
	 * has already proved which node is asking, and this checks the workload is placed there.
	 */
	async identityFor(
		nodeId: string,
		desiredId: string,
		audience: string = WORKLOAD_IDENTITY_AUDIENCE,
	): Promise<WorkloadIdentityResponse> {
		return identityFor(this.ctx, nodeId, desiredId, audience);
	}

	/** Apply the agent's actual-state report from a heartbeat. */
	applyHeartbeat(
		nodeId: string,
		reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
		/** The desired-state version the node has converged to, when it reports one. */
		actualStateVersion?: number,
	): void {
		applyHeartbeat(this.ctx, nodeId, reports, actualStateVersion);
	}

	/**
	 * Keep the edge's counter windows for the canary judge (HA-PLAN H25 "Canary"). Only kept while
	 * the release phase is on; sorted by `to` so old windows leave cheaply.
	 */
	recordUpstreamCounters(nodeId: string, counters: readonly UpstreamCounter[]): void {
		recordUpstreamCounters(this.ctx, this.upstreamCounters, nodeId, counters);
	}

	// ------------------------------------------------------------------ rolling deploys (SCALING §4)

	/**
	 * Advance every rollout by at most one copy. A copy is restarted on the new release only when
	 * every copy already on it is confirmed running, so a set never loses more than one copy at a
	 * time. A copy that fails, or does not come up in time, pauses the rollout: the copies not yet
	 * reached keep serving the previous release, and nothing more is touched until a human acts.
	 * A release command gates the first copy (H25, I16); with `rollout.canary` the first copies
	 * soak and are judged on the edge's own counters before the rest follow.
	 * Called by the controller that holds the failover lease.
	 */
	rolloutTick(now: number = this.ctx.now()): Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }> {
		return rolloutTick(this.ctx, this.upstreamCounters, now);
	}

	/** Carry on with a paused rollout: the failed copy is retried, then the rest follow. */
	resumeRollout(principal: Principal, project: ProjectRow): void {
		resumeRollout(this.ctx, principal, project);
	}

	// ------------------------------------------------------------------ scaling (SCALING §2–§3)

	/**
	 * Change how many copies run, without a deploy. Copies that stay are not touched; new ones are
	 * placed on nodes with room and removed ones are the highest indices. Nothing is written when
	 * the fleet cannot take the copies, unless `partial` asks for as many as fit (the autoscaler).
	 */
	scaleCopies(
		project: ProjectRow,
		replicas: number,
		options: { partial?: boolean } = {},
	): { from: number; to: number; added: Array<{ index: number; nodeId: string }>; removed: Array<{ index: number; nodeId: string }> } {
		return scaleCopies(this.ctx, project, replicas, options);
	}

	/** How many copies this fleet could run right now, counting the ones that already do. */
	scaleCapacity(project: ProjectRow, workload: WorkloadRow | null, spec: WorkloadSpec): number {
		return scaleCapacity(this.ctx, project, workload, spec);
	}

	/** The runner pool as GitHub reports it, for the dashboard and `GET .../runners`. */
	async runnerPool(principal: Principal, project: ProjectRow): Promise<GithubRunnerPoolView | null> {
		return runnerPool(this.ctx, principal, project);
	}

	/**
	 * The node a project must run on because of its attached databases, private storage and
	 * brokers, or null when nothing pins it. Throws when they live on different nodes.
	 */
	attachmentNode(projectId: string): string | null {
		return attachmentNode(this.ctx, projectId);
	}

	/** Edge node id (config or first edge), for placement by other services. */
	edgeNode(): string | null {
		return edgeNodeId(this.ctx);
	}

	/** Placement candidates with current reservations (workloads + databases). */
	placementCandidates(): PlacementCandidate[] {
		return candidates(this.ctx);
	}
}
