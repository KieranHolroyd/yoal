import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { deployments, nodes, projects, releases, workloadReplicas, workloads } from '@yoal/db';
import {
	RUN_LEASES_CAPABILITY,
	resolvedSpread,
	DEFAULT_REGION,
	orgNetworkName,
	parseWorkloadReplicaId,
	idleStopApplies,
	STORAGE_STS_CAPABILITY,
	WORKLOAD_IDENTITY_AUDIENCE,
	WORKLOAD_IDENTITY_CAPABILITY,
	WORKLOAD_IDENTITY_MOUNT_PATH,
	WORKLOAD_IDENTITY_TOKEN_ENV,
	WORKLOAD_IDENTITY_URL_ENV,
	workloadIdentityUrl,
	workloadReplicaId,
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
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { CoreError, NotFoundError, ValidationError } from './errors.ts';
import { resolvePlacement, schedulingBlocker, type PlacementCandidate } from './placement.ts';
import { planReplicas } from './replicas.ts';
import type { BalanceNode, BalanceUnit } from './rebalance.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import { workloadGetsIdentity } from './iam/workload-identity.ts';
import type { ProjectRow } from './projects.ts';
import { PlacementRefusalLog } from './placement-refusals.ts';
import {
	ACTIVE_STATUSES,
	RUN_LEASE_MARGIN_SECONDS,
	type WorkloadRow,
	type ReplicaCopy,
	type MoveReason,
	type ResolvedWorkload,
} from './workloads/types.ts';
import { reservedMemoryMb, upstreamFor, activationVersion, desiredImage, placementSpecFor } from './workloads/pure.ts';
import type { UpstreamCounterWindow } from './workloads/rollouts.ts';
import {
	attachmentNode,
	hasAttachments,
	gatewayCrossNode as canGatewayCrossNode,
	attachmentsVersion,
} from './workloads/attachments.ts';
import { copyCandidates, scalingMode, effectiveSpread, replicaCandidates } from './workloads/candidates.ts';
import { capacity, capacityInternal, capacityOverview, candidates as nodeCandidates } from './workloads/capacity.ts';
import { setSpec, setVariables, refreshLiveEnv, remove } from './workloads/configure.ts';
import {
	copyPlacements,
	copyRelease,
	reconcileEndpoints,
	awaitingRelease as isAwaitingRelease,
} from './workloads/copies.ts';
import { plan, syncDeployment, record } from './workloads/deploy.ts';
import { applyHeartbeat } from './workloads/heartbeat.ts';
import { nodeHasCapability, edgeNodeId, nearNodeIds, canHost } from './workloads/nodes.ts';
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
	requireProject,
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
	setSpec(principal: Principal, project: ProjectRow, input: WorkloadSpecInput): WorkloadView | null {
		return setSpec(this.ctx, principal, project, input);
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
		const replicaRows = this.ctx.db
			.select()
			.from(workloadReplicas)
			.where(eq(workloadReplicas.nodeId, nodeId))
			.all();
		const replicaWorkloadIds = [...new Set(replicaRows.map((row) => row.workloadId))];
		const rows = this.ctx.db
			.select({ workload: workloads, project: projects, deployment: deployments })
			.from(workloads)
			.innerJoin(projects, eq(projects.id, workloads.projectId))
			.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
			.where(
				and(
					or(
						eq(workloads.nodeId, nodeId),
						// A surge move: the old node keeps its copy until the new one reports running.
						eq(workloads.movingFromNodeId, nodeId),
						replicaWorkloadIds.length > 0 ? inArray(workloads.id, replicaWorkloadIds) : sql`0`,
					),
					isNull(projects.deletedAt),
					eq(deployments.status, 'active'),
				),
			)
			.all();

		// Apps whose database is moving stay listed but stopped, so the agent keeps their state (D97).
		const quiesced = this.ctx.moves.quiescedProjectIds();
		// A suspended or deleting org's apps stay listed but stopped, like a quiesced app, so the
		// agent keeps their containers and data until an unsuspend or the purge (docs/ORGANISATIONS.md O10).
		const inactiveOrgs = this.ctx.orgs.inactiveOrgIds();
		const identityNode = nodeHasCapability(this.ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY);
		return rows.flatMap(({ workload, project, deployment: current }) => {
			const currentSpec = specOf(this.ctx, project, workload);
			// A release command holds the new release back (H25, I16): until it succeeds every copy
			// keeps the deployment before, and a first deploy with no old copy renders nothing, so
			// the app cannot start ahead of its migrations.
			const awaitingRelease = isAwaitingRelease(this.ctx, workload, currentSpec);
			// Normally the rollout records the release the copies still run. If that pointer was
			// pruned, fall back to the deployment on the copies themselves, so a gated rollout never
			// blanks an app that has something running.
			const held = awaitingRelease ? copyRelease(this.ctx, workload.rolloutFromDeploymentId) ?? this.heldCopyRelease(workload) : null;
			// Nothing to hold and nothing running: a first deploy awaits its command with no copies.
			if (awaitingRelease && !held) return [];
			const released = held?.deployment ?? current;
			const releasedSpec = held?.spec ?? currentSpec;
			const isolated = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
			const volumes = this.ctx.appVolumes.mountsForWorkload(workload.id);
			// One copy of this workload as it should run on this node, on the given release. Every
			// copy runs the workload's own deployment except, mid-rollout, the ones not reached yet.
			const render = (deployment: typeof current, spec: WorkloadSpec, cpus: number): WorkloadDesired => {
				const release = this.ctx.db
					.select({ sha256: releases.sha256 })
					.from(releases)
					.where(eq(releases.id, deployment.releaseId))
					.get();
				const worker = spec.ingress === 'none';
				const addHosts = spec.runtime === 'container' ? this.ctx.databases.containerAddHosts(project.id, nodeId) : [];
				return {
					id: workload.id,
					projectId: project.id,
					projectSlug: project.slug,
					deploymentId: deployment.id,
					...(isolated ? { orgId: project.orgId, networkName: orgNetworkName(project.orgId) } : {}),
					runtime: spec.runtime,
					// Desired, not observed. The row's status is the agent's last report; echoing a
					// reported `stopped` back (an idle-stopped function, a crashed unit) makes the agent
					// remove the units, so the socket stops listening and the app never cold-starts again.
					status: quiesced.has(project.id) || inactiveOrgs.has(project.orgId) ? 'stopped' : 'running',
					release: release?.sha256 ?? null,
					...(spec.command ? { command: spec.command } : {}),
					// Node apps only (D125): every Bun workload's desired state stays byte-for-byte the same.
					...(spec.runtime === 'process' && spec.engine === 'node' ? { engine: 'node' as const } : {}),
					...(spec.image ? { image: desiredImage(spec) } : {}),
					// A function owns a socket per replica (phase 4). Replica 0 keeps the workload id, so
					// a single-host function dials `<workload-id>.sock`, matching the helper's socket unit.
					upstream:
						spec.runtime === 'function'
							? upstreamFor(workload.id, spec)
							: (workload.upstream ?? upstreamFor(project.id, spec)),
					// The row holds the whole reservation (D90); each unit is capped at one replica's share.
					memoryMb: spec.memoryMb,
					cpus,
					port: spec.port,
					healthPath: spec.healthPath,
					// D381: only when set, so every other workload's desired state is unchanged. The
					// capability gate strips `readinessPath` unless RELEASE_PHASE and `release-phase` hold.
					...(spec.readinessPath && !worker ? { readinessPath: spec.readinessPath } : {}),
					...(spec.healthTimeoutSeconds !== undefined ? { healthTimeoutSeconds: spec.healthTimeoutSeconds } : {}),
					...(spec.healthIntervalSeconds !== undefined ? { healthIntervalSeconds: spec.healthIntervalSeconds } : {}),
					socketActivation: worker || spec.runtime === 'compose' ? false : spec.socketActivation,
					// Scale to zero for process apps (D121); only sent when it applies, so every other
					// workload's desired state is byte-for-byte what it was.
					// Only while the app runs one copy (D474): an autoscaled app scales down to one first.
					...(spec.idleStopSeconds && idleStopApplies(spec) ? { idleStopSeconds: spec.idleStopSeconds } : {}),
					// Rendered for the node that asks: attachments resolve to that node's loopback
					// endpoints, and a copy still running on the node it is leaving keeps its version.
					activationVersion: activationVersion(
						spec,
						attachmentsVersion(this.ctx, project.id, nodeId, spec.runtime, project.orgId, spec),
					),
					env: spec.env,
					secrets: spec.secrets,
					dataSizeMb: spec.data?.sizeMb ?? null,
					...(volumes.length > 0 ? { volumes } : {}),
					...(addHosts.length > 0 ? { addHosts } : {}),
					...(worker ? { ingress: 'none' as const } : {}),
					...(spec.runner ? { runner: { provider: 'github' as const } } : {}),
					...(spec.function ? { function: spec.function } : {}),
					// Compose services, volumes and routes. Host ports were assigned at deploy time.
					...(spec.compose ? { compose: spec.compose } : {}),
					// A marker only; the token arrives through activation. Old agents never see it.
					...(identityNode && workloadGetsIdentity(spec) ? { identity: true as const } : {}),
				};
			};
			const spec = releasedSpec;
			const base = render(released, spec, workload.cpus);
			// A spread workload carries only the copies assigned to this node (C4).
			const assigned = replicaRows.filter((row) => row.workloadId === workload.id);
			if (assigned.length > 0) {
				return assigned.map((row) => {
					const id = workloadReplicaId(workload.id, row.replicaIndex);
					// Not yet reached by a rollout: this copy still runs the release before.
					const previous = row.deploymentId && row.deploymentId !== released.id ? copyRelease(this.ctx, row.deploymentId) : null;
					const copy = previous ? render(previous.deployment, previous.spec, Math.round(previous.spec.cpus)) : base;
					const copySpec = previous?.spec ?? spec;
					return {
						...copy,
						id,
						...(copySpec.runtime === 'function' ? { upstream: upstreamFor(id, copySpec) } : {}),
						replica: { index: row.replicaIndex },
					};
				});
			}
			// Plain single-copy workloads keep exactly the desired state they had before plan 21. A lone
			// worker that may be restarted elsewhere carries the lease that makes that safe (§8.4).
			if (spec.replicas === 1 && !spec.runner) {
				const ttlSeconds = this.runLeaseSeconds(project, workload, spec);
				return [ttlSeconds === null ? base : { ...base, runLease: { ttlSeconds } }];
			}
			return Array.from({ length: spec.replicas }, (_, index) => {
				const id = workloadReplicaId(workload.id, index);
				return {
					...base,
					id,
					// Each replica gets its own socket and therefore its own workerd host.
					...(spec.runtime === 'function' ? { upstream: upstreamFor(id, spec) } : {}),
					replica: { index },
				};
			});
		});
	}

	/**
	 * The release a gated workload's copies still run when the rollout's pointer is gone: the
	 * lowest-indexed copy that names an old, still-runnable deployment. Never a copy with no
	 * deployment of its own (that would be the held release) and never the held release itself.
	 */
	private heldCopyRelease(workload: WorkloadRow): ReturnType<typeof copyRelease> {
		const rows = this.ctx.db
			.select({ deploymentId: workloadReplicas.deploymentId })
			.from(workloadReplicas)
			.where(and(eq(workloadReplicas.workloadId, workload.id), isNotNull(workloadReplicas.deploymentId)))
			.orderBy(workloadReplicas.replicaIndex)
			.all();
		for (const row of rows) {
			if (row.deploymentId === workload.deploymentId) continue;
			const release = copyRelease(this.ctx, row.deploymentId);
			if (release) return release;
		}
		return null;
	}

	/**
	 * Container images this node should pull now, so a rollout or a failover onto it does not wait
	 * for the pull (HA-PLAN H25 "image pre-pull"). Only the new release's image, and only for a node
	 * that holds a copy of the app or could take one while the app is rolling; nothing runs and no
	 * credentials are carried here (the agent pulls under the app's own registry identity).
	 */
	imagePrePullsForNode(nodeId: string): ImagePrePull[] {
		if (!featureEnabled(this.ctx.config, 'RELEASE_PHASE')) return [];
		const pulls: ImagePrePull[] = [];
		const rows = this.ctx.db
			.select({ workload: workloads, project: projects })
			.from(workloads)
			.innerJoin(projects, eq(projects.id, workloads.projectId))
			.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
			.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
			.all();
		for (const { workload, project } of rows) {
			if (pulls.length >= 200) break;
			const spec = specOf(this.ctx, project as ProjectRow, workload);
			if (spec.runtime !== 'container' || !spec.image) continue;
			const image = desiredImage(spec);
			if (!image) continue;
			// `copyPlacements` synthesises the single-copy shape when there are no replica rows,
			// which is exactly the steady state of the apps that need a failover reserve.
			const copies = copyPlacements(this.ctx, workload);
			const here = copies.find((copy) => copy.nodeId === nodeId);
			const rolling = workload.rolloutStatus === 'rolling';
			if (here) {
				// Already on this image: nothing to pull.
				const hereDeployment = (here as { deploymentId?: string | null }).deploymentId ?? null;
				const running = hereDeployment && hereDeployment !== workload.deploymentId ? copyRelease(this.ctx, hereDeployment) : null;
				if (running && desiredImage(running.spec) === image) continue;
				pulls.push({ workloadId: workload.id, image });
				continue;
			}
			// A spread set has another copy to serve while this one moves, so its reserve is only
			// needed during a rollout. A single-copy app has no such copy: every eligible node is
			// its failover reserve, and the image must be there before the node that dies does.
			if (!rolling && copies.length !== 1) continue;
			// The failover reserve: one possible destination for a copy while the app rolls or if
			// its only node is lost (HA-PLAN H28).
			const candidate = copyCandidates(this.ctx, project as ProjectRow, spec, workload.id).find((node) => node.id === nodeId);
			if (candidate) pulls.push({ workloadId: workload.id, image });
		}
		return pulls;
	}

	/**
	 * Everything the failover controller may re-place (docs/CLUSTERING.md §8.3, §3.10): each copy
	 * of a spread set, and each single-copy workload once the fleet has somewhere else to put it.
	 * A one-node install returns no single copies, so draining its only node stays what it was.
	 */
	replicaCopies(): ReplicaCopy[] {
		const copies: ReplicaCopy[] = [];
		const spreadWorkloads = new Set<string>();
		if (featureEnabled(this.ctx.config, 'MULTI_NODE_REPLICAS')) {
			const rows = this.ctx.db
				.select({ replica: workloadReplicas, workload: workloads, project: projects })
				.from(workloadReplicas)
				.innerJoin(workloads, eq(workloads.id, workloadReplicas.workloadId))
				.innerJoin(projects, eq(projects.id, workloadReplicas.projectId))
				.all();
			for (const { replica, workload, project } of rows) {
				spreadWorkloads.add(replica.workloadId);
				copies.push({
					id: replica.id,
					workloadId: replica.workloadId,
					projectId: replica.projectId,
					orgId: project.orgId,
					projectSlug: project.slug,
					nodeId: replica.nodeId,
					replicaIndex: replica.replicaIndex,
					status: replica.status,
					ingress: specOf(this.ctx, project as ProjectRow, workload).ingress === 'none' ? 'none' : 'http',
					updatedAt: replica.updatedAt,
				});
			}
		}
		if (!featureEnabled(this.ctx.config, 'WORKLOAD_MOVES')) return copies;
		const computeNodes = nodeCandidates(this.ctx).filter((candidate) => candidate.roles?.includes('compute') ?? true);
		if (computeNodes.length < 2) return copies;
		const failoverSingles = this.ctx.cluster.get().scheduling.failoverSingleCopies;
		const singles = this.ctx.db
			.select({ workload: workloads, project: projects })
			.from(workloads)
			.innerJoin(projects, eq(projects.id, workloads.projectId))
			.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
			.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
			.all();
		for (const { workload, project } of singles) {
			if (!workload.nodeId || spreadWorkloads.has(workload.id)) continue;
			const singleSpec = specOf(this.ctx, project as ProjectRow, workload);
			const ingress = singleSpec.ingress === 'none' ? 'none' : 'http';
			copies.push({
				id: workload.id,
				workloadId: workload.id,
				projectId: workload.projectId,
				orgId: project.orgId,
				projectSlug: project.slug,
				nodeId: workload.nodeId,
				replicaIndex: 0,
				status: workload.status,
				ingress,
				updatedAt: workload.updatedAt,
				single: true,
				// A worker may be started elsewhere only when its node is bound to stop it first.
				autoFailover: failoverSingles && (ingress === 'http' || this.runLeaseSeconds(project as ProjectRow, workload, singleSpec) !== null),
			});
		}
		return copies;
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
		if (project.placement !== 'auto')
			return project.placement === 'edge'
				? 'its placement pins it to the edge'
				: 'its placement pins it to this node; set the placement to auto to let it move';
		if (placementSpecFor(project)?.node) return 'its placement constraints name one node';
		if (this.ctx.relocations.isRelocating(project.id)) return 'it is already moving to another node with its data';
		if (this.ctx.moves.quiescedProjectIds().has(project.id)) return 'it is stopped while its database moves';
		if (spec.data) return 'it keeps a persistent data directory on this node';
		if (!options.ignoreVolumes && this.ctx.appVolumes.mountsForWorkload(workload.id).length > 0)
			return 'its app volumes live on this node';
		if (spec.runtime === 'compose') return 'a compose stack keeps its volumes and ports on this node';
		const crossNode =
			featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') && (spec.runtime === 'process' || canGatewayCrossNode(this.ctx, project, spec));
		if (crossNode) {
			if (canGatewayCrossNode(this.ctx, project, spec) && spec.runtime === 'container') {
				if (this.ctx.storage.requiredNode(project.id)) return 'its private storage lives on that node';
				if (this.ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
				return null;
			}
			if (this.ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
			return null;
		}
		try {
			if (attachmentNode(this.ctx, project.id)) return 'it runs next to its attached database, storage or broker (D56)';
		} catch {
			return 'its attachments live on different nodes';
		}
		return null;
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
		const config = this.ctx.cluster.get();
		if (!config.scheduling.workerRunLeases || !config.failover.enabled || !config.scheduling.failoverSingleCopies) return null;
		if (!featureEnabled(this.ctx.config, 'WORKLOAD_MOVES')) return null;
		if (spec.ingress !== 'none' || spec.replicas !== 1 || spec.runner || !workload.nodeId) return null;
		const ttl = config.scheduling.runLeaseSeconds;
		// The node must have surely stopped it before the fleet starts another.
		if (config.replicas.failoverGraceSeconds < ttl + RUN_LEASE_MARGIN_SECONDS) return null;
		if (!nodeHasCapability(this.ctx, workload.nodeId, RUN_LEASES_CAPABILITY)) return null;
		// A worker that cannot move gains nothing from a lease and would only be stopped by it.
		if (this.moveBlocker(project, workload, spec)) return null;
		const computeNodes = this.ctx.db.select().from(nodes).all().filter((node) => this.ctx.nodes.view(node).roles.includes('compute'));
		return computeNodes.length >= 2 ? ttl : null;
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
		const row = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.id, copyId)).get();
		if (!row) {
			const single = this.ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
			return single ? this.planSingleMove(single, exclude, to, options) : { ok: false, message: 'The copy no longer exists.' };
		}
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.id, row.workloadId)).get();
		if (!workload) return { ok: false, message: 'The workload no longer exists.' };
		const project = requireProject(this.ctx, workload.projectId);
		const spec = specOf(this.ctx, project, workload);
		const siblings = this.ctx.db
			.select()
			.from(workloadReplicas)
			.where(eq(workloadReplicas.workloadId, row.workloadId))
			.all()
			.filter((other) => other.id !== row.id);
		const all = nodeCandidates(this.ctx, { excludeWorkloadId: workload.id });
		const zoneOf = new Map(all.map((candidate) => [candidate.id, candidate.zone ?? 'default']));
		const spread = effectiveSpread(this.ctx, resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread));
		const keptNodes = new Set(siblings.map((other) => other.nodeId));
		const keptZones = new Set(siblings.map((other) => zoneOf.get(other.nodeId) ?? 'default'));
		const regionOfNode = new Map(all.map((candidate) => [candidate.id, candidate.region ?? DEFAULT_REGION]));
		const keptRegions = new Set(siblings.map((other) => regionOfNode.get(other.nodeId) ?? DEFAULT_REGION));
		// The siblings still hold their own shares; only this copy's room was given back above.
		const share = Math.ceil(workload.memoryMb / Math.max(1, siblings.length + 1));
		for (const candidate of all) if (keptNodes.has(candidate.id)) candidate.reservedMemoryMb += share;
		const candidates = replicaCandidates(
			this.ctx,
			all
				.filter((candidate) => candidate.id !== row.nodeId && !exclude.has(candidate.id))
				.filter((candidate) => to === undefined || candidate.id === to)
				.filter((candidate) => !keptNodes.has(candidate.id))
				.filter((candidate) => spread !== 'zone' || !keptZones.has(candidate.zone ?? 'default'))
				.filter((candidate) => spread !== 'region' || !keptRegions.has(candidate.region ?? DEFAULT_REGION))
				.filter((candidate) => schedulingBlocker(candidate, placementSpecFor(project)?.tolerations) === null)
				.filter((candidate) => canHost(this.ctx, candidate.id, spec, workload.projectId)),
		);
		if (candidates.length === 0)
			return { ok: false, message: 'placement_blocked: no other online node can take this copy.' };
		const planned = planReplicas({
			regions: featureEnabled(this.ctx.config, 'REGIONS'),
			count: 1,
			memoryMb: spec.memoryMb,
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			spread,
			strategy: this.ctx.cluster.get().scheduling.strategy,
			candidates,
		});
		if (!planned.ok) return { ok: false, message: `placement_blocked: ${planned.message}` };
		const target = planned.plan.assignments[0]!;
		return { ok: true, nodeId: target.nodeId, nodeName: candidates.find((c) => c.id === target.nodeId)?.name ?? target.nodeId };
	}

	private planSingleMove(
		workload: WorkloadRow,
		exclude: ReadonlySet<string>,
		to?: string,
		options: { ignoreVolumes?: boolean } = {},
	): { ok: true; nodeId: string; nodeName: string } | { ok: false; message: string } {
		if (!workload.nodeId) return { ok: false, message: 'The workload has not been placed yet.' };
		const project = requireProject(this.ctx, workload.projectId);
		const spec = specOf(this.ctx, project, workload);
		const blocker = this.moveBlocker(project, workload, spec, options);
		if (blocker) return { ok: false, message: `placement_blocked: ${project.slug} cannot move because ${blocker}.` };
		const candidates = nodeCandidates(this.ctx, { excludeWorkloadId: workload.id }).filter(
			(candidate) =>
				candidate.id !== workload.nodeId && !exclude.has(candidate.id) && canHost(this.ctx, candidate.id, spec, workload.projectId),
		);
		if (candidates.length === 0)
			return { ok: false, message: 'placement_blocked: no other online node can take this workload.' };
		const placementSpec = placementSpecFor(project);
		const decision = resolvePlacement({
			runtime: effectiveRuntime(project),
			requested: to ?? 'auto',
			memoryMb: reservedMemoryMb(spec),
			cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
			edgeNodeId: edgeNodeId(this.ctx),
			candidates,
			spec: placementSpec,
			nearNodeIds: placementSpec?.near ? nearNodeIds(this.ctx, placementSpec.near) : undefined,
			strategy: this.ctx.cluster.get().scheduling.strategy,
		});
		if (!decision.ok) return { ok: false, message: `placement_blocked: ${decision.message}` };
		return {
			ok: true,
			nodeId: decision.nodeId,
			nodeName: candidates.find((candidate) => candidate.id === decision.nodeId)?.name ?? decision.nodeId,
		};
	}

	/**
	 * Re-place one copy (§8.3 step 6): the row keeps its index, records why it moved and goes
	 * `pending` until the new node reports it. Desired state for both nodes and the ingress
	 * upstreams follow from the bump. The caller (the failover controller) holds the lease.
	 */
	moveReplica(copyId: string, nodeId: string, reason: MoveReason): void {
		const row = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.id, copyId)).get();
		if (!row) {
			const single = this.ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
			if (!single) throw new NotFoundError('Workload replica');
			this.moveSingle(single, nodeId, reason);
			return;
		}
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.id, row.workloadId)).get();
		if (!workload) throw new NotFoundError('Workload');
		const now = this.ctx.now();
		this.ctx.db
			.update(workloadReplicas)
			.set({ nodeId, status: 'pending', placementReason: reason, updatedAt: now })
			.where(eq(workloadReplicas.id, row.id))
			.run();
		if (row.replicaIndex === 0)
			this.ctx.db
				.update(workloads)
				.set({ nodeId, status: 'pending', updatedAt: now })
				.where(eq(workloads.id, workload.id))
				.run();
		// The copy's new node needs the loopback endpoints a deploy would have given it, or its
		// attachment env is empty (no DATABASE_URL) and it crash-loops; the old node's are freed.
		reconcileEndpoints(this.ctx, workload.projectId, [row.nodeId]);
		this.ctx.projects.bump(requireProject(this.ctx, workload.projectId).orgId);
	}

	/**
	 * Move a single-copy workload. An HTTP app with nothing attached moves with a **surge**: the
	 * new node starts its copy while the old one keeps serving, and the route follows only once
	 * the new copy reports `running` (`applyHeartbeat`). A failover has no old copy to keep, a
	 * worker must not run twice, and an attached app's environment names its node's loopback
	 * ports, so those three stop on the old node and start on the new one.
	 */
	private moveSingle(workload: WorkloadRow, nodeId: string, reason: MoveReason): void {
		const from = workload.nodeId;
		if (!from || from === nodeId) return;
		const project = requireProject(this.ctx, workload.projectId);
		const spec = specOf(this.ctx, project, workload);
		const now = this.ctx.now();
		const sourceOnline =
			this.ctx.db.select({ status: nodes.status }).from(nodes).where(eq(nodes.id, from)).get()?.status !== 'offline';
		const surge = reason !== 'failover' && sourceOnline && spec.ingress !== 'none' && !hasAttachments(this.ctx, project.id);
		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.update(workloads)
				.set({
					nodeId,
					status: 'pending',
					message: null,
					movingFromNodeId: surge ? from : null,
					movedAt: now,
					placementReason: reason,
					updatedAt: now,
				})
				.where(eq(workloads.id, workload.id))
				.run();
			// The deployments a rollback would restore follow the workload, as an app move does (D97).
			this.ctx.db
				.update(deployments)
				.set({ nodeId })
				.where(and(eq(deployments.projectId, project.id), eq(deployments.nodeId, from)))
				.run();
		})();
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') && spec.runtime === 'process') {
			// The new node gets its loopback endpoints; the old node's are freed now the row moved.
			this.ctx.endpoints.reconcile(project.id, nodeId);
			this.ctx.endpoints.reconcile(null, from);
		}
		this.ctx.projects.bump(project.orgId);
	}

	/**
	 * Undo a surge move that never came up: the old node still runs its copy, so the workload
	 * goes back to it and the new node is told to stop. Returns false when there was no surge
	 * to undo (a stop/start move has nothing to fall back to).
	 */
	rollbackMove(copyId: string): boolean {
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.id, copyId)).get();
		if (!workload?.movingFromNodeId || !workload.nodeId) return false;
		const back = workload.movingFromNodeId;
		const failed = workload.nodeId;
		const now = this.ctx.now();
		this.ctx.sqlite.transaction(() => {
			this.ctx.db
				.update(workloads)
				.set({ nodeId: back, movingFromNodeId: null, status: 'running', message: null, movedAt: now, updatedAt: now })
				.where(eq(workloads.id, workload.id))
				.run();
			this.ctx.db
				.update(deployments)
				.set({ nodeId: back })
				.where(and(eq(deployments.projectId, workload.projectId), eq(deployments.nodeId, failed)))
				.run();
		})();
		this.ctx.projects.bump(workload.orgId);
		return true;
	}

	/** A move with data switched the workload's node: bring each node's service endpoints in step. */
	afterRelocation(projectId: string, fromNodeId: string): void {
		reconcileEndpoints(this.ctx, projectId, [fromNodeId]);
	}

	/** Does this node run (or still run, mid-move) the given copy of the workload? */
	runsOnNode(row: Pick<WorkloadRow, 'id' | 'nodeId' | 'movingFromNodeId'>, replica: number, nodeId: string): boolean {
		if (row.nodeId === nodeId || row.movingFromNodeId === nodeId) return true;
		return Boolean(
			this.ctx.db
				.select({ id: workloadReplicas.id })
				.from(workloadReplicas)
				.where(
					and(
						eq(workloadReplicas.workloadId, row.id),
						eq(workloadReplicas.replicaIndex, replica),
						eq(workloadReplicas.nodeId, nodeId),
					),
				)
				.get(),
		);
	}

	/**
	 * The fleet as the rebalance planner sees it (§3.10): each node's ceiling and reservations, and
	 * every copy with the reason it must stay, if any.
	 */
	balanceSnapshot(exclude: ReadonlySet<string> = new Set()): { nodes: BalanceNode[]; units: BalanceUnit[] } {
		const candidates = nodeCandidates(this.ctx);
		const zoneOf = new Map(candidates.map((candidate) => [candidate.id, candidate.zone ?? 'default']));
		const regionByNode = new Map(candidates.map((candidate) => [candidate.id, candidate.region ?? DEFAULT_REGION]));
		const zonesInRegions = (regions: string[]): string[] => {
			const wanted = new Set(regions);
			return [...new Set(candidates.filter((candidate) => wanted.has(candidate.region ?? DEFAULT_REGION)).map((candidate) => candidate.zone ?? 'default'))];
		};
		const balanceNodes: BalanceNode[] = candidates.map((candidate) => ({
			id: candidate.id,
			name: candidate.name,
			zone: candidate.zone ?? 'default',
			// A node whose host memory is nearly full gives work away but takes none.
			eligible:
				candidate.status === 'online' &&
				(candidate.roles?.includes('compute') ?? true) &&
				!exclude.has(candidate.id) &&
				!candidate.pressured,
			capacityMb: candidate.sliceMemoryMb,
			reservedMb: candidate.reservedMemoryMb,
			cpuCapacityMillis: candidate.cpuBudgetMillis ?? null,
			reservedCpuMillis: candidate.reservedCpuMillis ?? 0,
		}));
		const rows = this.ctx.db
			.select({ workload: workloads, project: projects })
			.from(workloads)
			.innerJoin(projects, eq(projects.id, workloads.projectId))
			.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
			.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
			.all();
		const replicaRows = featureEnabled(this.ctx.config, 'MULTI_NODE_REPLICAS')
			? this.ctx.db.select().from(workloadReplicas).all()
			: [];
		const units: BalanceUnit[] = [];
		for (const { workload, project } of rows) {
			if (!workload.nodeId || !ACTIVE_STATUSES.includes(workload.status)) continue;
			const spec = specOf(this.ctx, project as ProjectRow, workload);
			const spread = effectiveSpread(this.ctx, resolvedSpread(spec.placement, placementSpecFor(project as ProjectRow), this.ctx.cluster.get().replicas.spread));
			const allowed = candidates.filter((candidate) => canHost(this.ctx, candidate.id, spec, workload.projectId)).map((candidate) => candidate.id);
			const allowedNodeIds = allowed.length === candidates.length ? null : allowed;
			const copies = replicaRows.filter((row) => row.workloadId === workload.id);
			if (copies.length === 0) {
				units.push({
					id: workload.id,
					label: project.slug,
					nodeId: workload.nodeId,
					memoryMb: workload.memoryMb,
					cpuMillis: workload.cpus * 1000,
					blocker: workload.movingFromNodeId
						? 'it is already moving'
						: this.moveBlocker(project as ProjectRow, workload, spec),
					avoidNodeIds: [],
					avoidZones: [],
					allowedNodeIds,
				});
				continue;
			}
			for (const copy of copies) {
				const siblings = copies.filter((other) => other.id !== copy.id);
				units.push({
					id: copy.id,
					label: `${project.slug} [r${copy.replicaIndex}]`,
					nodeId: copy.nodeId,
					memoryMb: Math.ceil(workload.memoryMb / copies.length),
					cpuMillis: workload.cpus * 1000,
					blocker: copy.status === 'pending' ? 'it is already moving' : null,
					avoidNodeIds: siblings.map((other) => other.nodeId),
					// A zone is in exactly one region, so avoiding every zone of a sibling's region is
					// exactly avoiding that region (HA-PLAN H26).
					avoidZones:
						spread === 'zone'
							? siblings.map((other) => zoneOf.get(other.nodeId) ?? 'default')
							: spread === 'region'
								? zonesInRegions(siblings.map((other) => regionByNode.get(other.nodeId) ?? DEFAULT_REGION))
								: [],
					allowedNodeIds,
				});
			}
		}
		return { nodes: balanceNodes, units };
	}

	/**
	 * Decrypted values for one workload. The node token must own the workload's node; the payload
	 * is never cached on disk by the agent.
	 */
	activation(nodeId: string, desiredId: string): WorkloadActivation {
		// Read replicas (`db_dbr_…`) carry the database prefix too, so route them first (C7).
		if (this.ctx.databaseReplicas.isReplicaWorkloadId(desiredId))
			return this.ctx.databaseReplicas.activation(nodeId, desiredId);
		if (this.ctx.databases.isDatabaseId(desiredId)) return this.ctx.databases.activation(nodeId, desiredId);
		if (this.ctx.storage.isStorageId(desiredId)) return this.ctx.storage.activation(nodeId, desiredId);
		if (this.ctx.brokers.isBrokerId(desiredId)) return this.ctx.brokers.activation(nodeId, desiredId);
		if (this.ctx.ai.isAiServerId(desiredId)) return this.ctx.ai.activation(nodeId, desiredId);
		if (this.ctx.kubernetes.isMachineId(desiredId)) return this.ctx.kubernetes.activation(nodeId, desiredId);
		if (this.ctx.registry.isRegistryId(desiredId)) return this.ctx.registry.activation(nodeId, desiredId);
		if (this.ctx.cloudShells.isShellId(desiredId)) return this.ctx.cloudShells.activation(nodeId, desiredId);
		const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		if (!row) throw new NotFoundError('Workload');
		this.assertWorkloadOnNode(row, workloadId, replica, nodeId);
		const project = requireProject(this.ctx, row.projectId);
		// A copy a rollout has not reached yet is activated with the release it still runs.
		const copy = this.ctx.db
			.select()
			.from(workloadReplicas)
			.where(
				and(
					eq(workloadReplicas.workloadId, workloadId),
					eq(workloadReplicas.replicaIndex, replica),
					eq(workloadReplicas.nodeId, nodeId),
				),
			)
			.get();
		const previous = copy?.deploymentId && copy.deploymentId !== row.deploymentId ? copyRelease(this.ctx, copy.deploymentId) : null;
		const spec = previous?.spec ?? specOf(this.ctx, project, row);
		const deploymentId = previous?.deployment.id ?? row.deploymentId;
		if (!copy && replica >= spec.replicas) throw new NotFoundError('Workload replica');
		return this.activationPayload(nodeId, row, project, spec, deploymentId, desiredId);
	}

	/**
	 * The activation a release-command run gets (HA-PLAN H25): the new release's environment and
	 * secrets, as a copy of that release would get them on this node. The node holds the run lease,
	 * not necessarily a workload copy of its own, so this does not assert copy placement; the
	 * scheduler only serves a run to the node it leased it to.
	 */
	releaseActivation(nodeId: string, workloadId: string, releaseId: string): WorkloadActivation {
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		if (!row) throw new NotFoundError('Workload');
		const release = copyRelease(this.ctx, releaseId);
		if (!release || release.deployment.projectId !== row.projectId) throw new NotFoundError('Release');
		const project = requireProject(this.ctx, row.projectId);
		return this.activationPayload(nodeId, row, project, release.spec, releaseId, workloadId);
	}

	/** The env, files and registry credentials one spec gets on one node. */
	private activationPayload(
		nodeId: string,
		row: WorkloadRow,
		project: ProjectRow,
		spec: WorkloadSpec,
		deploymentId: string | null,
		desiredId: string,
	): WorkloadActivation {
		const appErrorEnv = this.ctx.appErrors.consumerEnv(row.projectId);
		if (appErrorEnv.SENTRY_DSN && deploymentId) {
			appErrorEnv.SENTRY_RELEASE = deploymentId;
			appErrorEnv.SENTRY_ENVIRONMENT = project.productionDeploymentId === deploymentId ? 'production' : 'preview';
		}
		// Attached database, storage and broker connection values sit under the spec's own env and secrets (D56, S4, D111).
		const env: Record<string, string> = {
			...this.ctx.email.consumerEnv(row.projectId),
			// The node that asks is the node the copy runs on: its loopback endpoints, not copy 0's.
			...this.ctx.brokers.consumerEnv(row.projectId, nodeId, spec.runtime),
			...this.ctx.ai.consumerEnv(row.projectId, nodeId, spec.runtime),
			...this.ctx.storage.consumerEnv(row.projectId, nodeId, spec.runtime),
			...this.ctx.databases.consumerEnv(row.projectId, nodeId, spec.runtime),
			...this.ctx.userPools.consumerEnv(row.projectId),
			...appErrorEnv,
			...spec.env,
		};
		const files: Record<string, string> = {};
		// A compose service may name secrets the top-level workload does not; resolve the union.
		const secretNames = new Set(spec.secrets.map((ref) => ref.name));
		for (const service of spec.compose?.services ?? []) for (const name of service.secrets) secretNames.add(name);
		for (const ref of spec.secrets) {
			const value = this.ctx.secrets.getValue(row.orgId, ref.name, ref.version, row.projectId);
			if (!value) continue;
			if (ref.delivery === 'file') files[ref.name] = value.value;
			else env[ref.name] = value.value;
		}
		// Compose services declare names only (secrets are delivered as env for containers).
		for (const name of secretNames) {
			if (Object.hasOwn(env, name)) continue;
			const value = this.ctx.secrets.getValue(row.orgId, name, undefined, row.projectId);
			if (value) env[name] = value.value;
		}
		// Containers pull with the org's credential for the image's registry (R2), if it has one.
		const registryAuth =
			spec.runtime === 'container'
				? this.ctx.registryCredentials.authForImage(row.orgId, spec.image, desiredId)
				: spec.compose
					? [
							...new Map(
								spec.compose.services.flatMap((service) =>
									this.ctx.registryCredentials
										.authForImage(row.orgId, service.image, `${desiredId}--${service.name}`)
										.map((entry) => [`${entry.registry}:${entry.username}`, entry] as const),
								),
							).values(),
						]
					: [];
		return {
			workloadId: desiredId,
			activationVersion: activationVersion(spec, attachmentsVersion(this.ctx, row.projectId, nodeId, spec.runtime, row.orgId, spec)),
			env,
			files,
			...(registryAuth.length > 0 ? { registryAuth } : {}),
		};
	}

	/**
	 * The activation the agent endpoint serves. A runner replica additionally gets a fresh,
	 * single-use JIT config on every call (D91): the agent only asks again after the replica's
	 * container exited, so each job runs on a newly registered runner.
	 */
	async activationFor(nodeId: string, desiredId: string): Promise<WorkloadActivation> {
		const activation = this.activation(nodeId, desiredId);
		const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		if (!row) return activation;
		const project = requireProject(this.ctx, row.projectId);
		const spec = specOf(this.ctx, project, row);
		if (spec.runner) {
			try {
				const env = await this.ctx.githubRunners.mintJitConfig({
					orgId: row.orgId,
					projectId: row.projectId,
					projectSlug: project.slug,
					workloadId: row.id,
					replica,
					runner: spec.runner,
				});
				if (row.message?.startsWith(RUNNER_MESSAGE_PREFIX)) this.ctx.githubRunners.noteFailure(row.id, null);
				return { ...activation, env: { ...activation.env, ...env } };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.ctx.githubRunners.noteFailure(row.id, `${RUNNER_MESSAGE_PREFIX}${message}`.slice(0, 500));
				throw error;
			}
		}
		if (!workloadGetsIdentity(spec) || !nodeHasCapability(this.ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY))
			return activation;
		const identity = await this.ctx.workloadIdentity.activation(row.id, WORKLOAD_IDENTITY_AUDIENCE);
		// Identity is only for process and container workloads; compose returns before this.
		const identityUrl = workloadIdentityUrl(spec.runtime === 'process' ? 'process' : 'container');
		// Attached storage gets short-lived STS credentials when the node understands them. Any
		// failure keeps the sealed attachment key already present in `activation.env` (IAM.md §7.4).
		const storage = await this.ctx.storage.workloadConsumerEnv(
			{ kind: 'workload', userId: row.id, orgId: row.orgId, role: 'viewer', permissions: new Set() },
			row.projectId,
			row.nodeId,
			spec.runtime,
			{ sts: nodeHasCapability(this.ctx, nodeId, STORAGE_STS_CAPABILITY) },
		);
		return {
			...activation,
			env: {
				...activation.env,
				...storage.env,
				// Platform values win over the user's environment: the token file is the workload's,
				// and the metadata endpoint is how it refreshes it.
				[WORKLOAD_IDENTITY_TOKEN_ENV]: WORKLOAD_IDENTITY_MOUNT_PATH,
				...(identityUrl ? { [WORKLOAD_IDENTITY_URL_ENV]: identityUrl } : {}),
			},
			identity,
			...(storage.sts.length > 0 ? { storageSts: storage.sts } : {}),
		};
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
		const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		if (!row) throw new NotFoundError('Workload');
		this.assertWorkloadOnNode(row, workloadId, replica, nodeId);
		const project = requireProject(this.ctx, row.projectId);
		const spec = specOf(this.ctx, project, row);
		if (replica >= spec.replicas) throw new NotFoundError('Workload replica');
		if (!workloadGetsIdentity(spec) || !nodeHasCapability(this.ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY))
			throw new ValidationError('This workload does not use workload identity.');
		return this.ctx.workloadIdentity.response(row.id, audience);
	}

	/** A spread copy (C4) lives on its own node; a copy re-placed by failover keeps its index. */
	private assertWorkloadOnNode(
		row: WorkloadRow,
		workloadId: string,
		replica: number,
		nodeId: string,
	): void {
		if (row.nodeId === nodeId || row.movingFromNodeId === nodeId) return;
		const spreadCopy = this.ctx.db
			.select({ id: workloadReplicas.id })
			.from(workloadReplicas)
			.where(
				and(
					eq(workloadReplicas.workloadId, workloadId),
					eq(workloadReplicas.replicaIndex, replica),
					eq(workloadReplicas.nodeId, nodeId),
				),
			)
			.get();
		if (!spreadCopy) throw new CoreError('forbidden', 'This workload is placed on another node.', 403);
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
		return nodeCandidates(this.ctx);
	}
}

const RUNNER_MESSAGE_PREFIX = 'Runner: ';
