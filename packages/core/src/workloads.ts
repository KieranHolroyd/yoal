import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { deploymentCanaries, deployments, nodes, projects, releases, workloadReplicas, workloads } from '@yoal/db';
import {
	RUN_LEASES_CAPABILITY,
	resolvedSpread,
	DEFAULT_REGION,
	ENDPOINTS_GATEWAY_CAPABILITY,
	orgNetworkName,
	parseWorkloadReplicaId,
	idleStopApplies,
	functionIsPython,
	STORAGE_STS_CAPABILITY,
	WORKLOAD_IDENTITY_AUDIENCE,
	WORKLOAD_IDENTITY_CAPABILITY,
	WORKLOAD_IDENTITY_MOUNT_PATH,
	WORKLOAD_IDENTITY_TOKEN_ENV,
	WORKLOAD_IDENTITY_URL_ENV,
	workloadIdentityUrl,
	workloadReplicaId,
	workloadSpecSchema,
	workloadVariablesSchema,
	type CanarySample,
	type ImagePrePull,
	type UpstreamCounter,
	type ScalingMode,
	type ComposeSpec,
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
	type WorkloadReplica,
	type EnvScope,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import { assertReleasePhaseSpec } from './release-phase-gate.ts';
import { judgeCanary } from './canary-judge.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { resolvePlacement, schedulingBlocker, type PlacementCandidate } from './placement.ts';
import { appSpecPortProblem, laterPortProblem, nodeAppPortClaims, nodePortConflict } from './host-ports.ts';
import { planReplicas } from './replicas.ts';
import type { BalanceNode, BalanceUnit } from './rebalance.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import { workloadGetsIdentity } from './iam/workload-identity.ts';
import { parseJson, newId } from './util.ts';
import type { ProjectRow } from './projects.ts';
import { PlacementRefusalLog } from './placement-refusals.ts';
import {
	ACTIVE_STATUSES,
	RUN_LEASE_MARGIN_SECONDS,
	type WorkloadRow,
	type ReplicaRow,
	type ReplicaCopy,
	type MoveReason,
	type ResolvedWorkload,
} from './workloads/types.ts';
import {
	reservedMemoryMb,
	aggregateReplicaReports,
	upstreamFor,
	primaryComposeRoute,
	composeMemoryMb,
	composeCpus,
	activationVersion,
	desiredImage,
	withEngineCommand,
	storedWorkloadRuntime,
	placementSpecFor,
} from './workloads/pure.ts';
import {
	attachmentNode,
	hasAttachments,
	gatewayCrossNode as canGatewayCrossNode,
	attachmentsVersion,
} from './workloads/attachments.ts';
import {
	copyCandidates,
	copyCandidateSet,
	scalingMode,
	effectiveSpread,
	replicaCandidates,
	withPortConflicts,
} from './workloads/candidates.ts';
import { capacity, capacityInternal, capacityOverview, candidates as nodeCandidates } from './workloads/capacity.ts';
import {
	writeCopies,
	copyPlacements,
	copyRelease,
	reconcileEndpoints,
	awaitingRelease as isAwaitingRelease,
} from './workloads/copies.ts';
import {
	nodeName,
	nodeHasCapability,
	edgeNodeId,
	nearNodeIds,
	assertFunctionTarget,
	assertNodeEngineTarget,
	canHost,
} from './workloads/nodes.ts';
import {
	projectSpec,
	defaultSpec,
	specOf,
	withEnvScope,
	liveEnvScope,
	assertEnvResolvable,
	assertRunnerResolvable,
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
 * How long the edge's per-upstream counter windows are kept in memory for a canary judge. A soak is
 * at most an hour (`rolloutSpecSchema`), and the judge only reads a window that begins at the
 * canary's settle time; the control plane losing a window makes it wait for the next heartbeat.
 */
const UPSTREAM_COUNTER_RETENTION_MS = 2 * 60 * 60 * 1000;
/** Most windows kept across all projects, so a large fleet cannot grow this without bound. */
const UPSTREAM_COUNTER_LIMIT = 20_000;

/**
 * Loopback ports Yoal assigns to compose services (Caddy dials one per exposed service). The
 * range is deliberately above the managed-service ranges so a stack never steals a database,
 * broker or storage port. Ports are stable for a service until the stack changes.
 */
const COMPOSE_PORT_MIN = 30_000;
const COMPOSE_PORT_MAX = 39_999;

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
	private readonly upstreamCounters: Array<UpstreamCounter & { nodeId: string }> = [];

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
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		const runtime = effectiveRuntime(project);
		let spec = withEngineCommand(
			workloadSpecSchema.parse({
				...(projectSpec(this.ctx, project) ?? defaultSpec(this.ctx, project)),
				...input,
				runtime: runtime === 'static' ? (input?.runtime ?? 'process') : runtime,
			}),
		);
		if (options.envScope) spec = withEnvScope(this.ctx, project, spec, options.envScope);
		if (runtime === 'static')
			throw new ValidationError(
				`Project "${project.slug}" is static. Create it with runtime "process", "container", "function" or "compose" to run a workload.`,
			);
		if (runtime === 'function' && !featureEnabled(this.ctx.config, 'FUNCTIONS'))
			throw new ValidationError('Functions are not enabled on this platform (YOAL_FEATURE_FUNCTIONS).');
		if (input) assertReleasePhaseSpec(this.ctx.config, input, projectSpec(this.ctx, project));
		if (runtime === 'compose') {
			if (!featureEnabled(this.ctx.config, 'COMPOSE'))
				throw new ValidationError('Compose stacks are not enabled on this platform (YOAL_FEATURE_COMPOSE).');
			if (!spec.compose) throw new ValidationError('A compose project needs a parsed compose spec.');
			// Admission is the whole stack: every service reserves its own memory and CPU share.
			spec = {
				...spec,
				memoryMb: composeMemoryMb(spec.compose),
				cpus: composeCpus(spec.compose),
				// Set after placement assigns the loopback ports; a stale stored value is replaced.
				port: spec.port,
				healthPath: primaryComposeRoute(spec.compose)?.healthPath ?? '/',
				// Services are containers; the helper rejects socket activation for a stack.
				socketActivation: false,
				// A stack with no exposed port is a worker: no route and no health probe.
				ingress: spec.compose.routes.length === 0 ? ('none' as const) : ('http' as const),
			};
		}
		// An app never takes a port the platform holds on every node (D225), nor newly one it has
		// reserved for later (HA-PLAN F2).
		const reservedPort = appSpecPortProblem(this.ctx, spec) ?? laterPortProblem(this.ctx, project.id, spec);
		if (reservedPort) throw new ValidationError(reservedPort);
		if (this.ctx.relocations.isRelocating(project.id))
			throw new ConflictError(`"${project.slug}" is stopped while it moves to another node with its data. Deploy again once the move finishes.`);
		if (this.ctx.moves.quiescedProjectIds().has(project.id))
			throw new ConflictError(
				`"${project.slug}" is stopped while a database it uses moves to another node. Deploy again once the move finishes.`,
			);
		// A project with attached databases or private storage normally runs next to them (D56, S5).
		// With C2 endpoints enabled, a process app may run elsewhere: the consumer gets a loopback
		// endpoint and the provider listens on the overlay. H24 extends that to containers when
		// ENDPOINTS_GATEWAY is on and the node's agent advertises the capability; private storage and
		// brokers still pin, because they have no gateway endpoint yet.
		const processCrossNode = featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') && runtime === 'process';
		let gatewayCrossNode = canGatewayCrossNode(this.ctx, project, spec);
		let crossNode = processCrossNode || gatewayCrossNode;
		let pinned = crossNode
			? gatewayCrossNode
				? (this.ctx.storage.requiredNode(project.id) ?? this.ctx.brokers.requiredNode(project.id))
				: this.ctx.brokers.requiredNode(project.id)
			: attachmentNode(this.ctx, project.id);
		// A node without the capability cannot run a container off its provider's node. Fall back to
		// today's same-node placement for that node instead of handing it fields it would ignore.
		if (gatewayCrossNode && pinned && !nodeHasCapability(this.ctx, pinned, ENDPOINTS_GATEWAY_CAPABILITY)) {
			gatewayCrossNode = false;
			crossNode = processCrossNode;
			pinned = attachmentNode(this.ctx, project.id);
		}
		if (pinned) {
			const conflict = crossNode
				? gatewayCrossNode
					? (this.ctx.storage.placementConflict(project, pinned) ?? this.ctx.brokers.placementConflict(project, pinned))
					: this.ctx.brokers.placementConflict(project, pinned)
				: (this.ctx.databases.placementConflict(project, pinned) ??
					this.ctx.storage.placementConflict(project, pinned) ??
					this.ctx.brokers.placementConflict(project, pinned));
			if (conflict) throw new ValidationError(conflict);
		}
		const placementSpec = placementSpecFor(project);
		const clusterConfig = this.ctx.cluster.get().replicas;
		const scheduling = this.ctx.cluster.get().scheduling;
		if (featureEnabled(this.ctx.config, 'MULTI_NODE_REPLICAS') && spec.replicas > clusterConfig.max)
			throw new ValidationError(`This install allows at most ${clusterConfig.max} replicas per workload.`);
		// A redeploy must not be refused for the room its own running copies already hold.
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get() ?? null;
		const { mode, blocker } = scalingMode(this.ctx, project, spec, existing);
		if (spec.replicas > 1 && mode === 'single')
			throw new ValidationError(`"${project.slug}" cannot run ${spec.replicas} copies: ${blocker}.`);
		let replicas: WorkloadReplica[] | undefined;
		let decision: ReturnType<typeof resolvePlacement>;
		if (spec.replicas > 1 && (mode === 'spread' || mode === 'stack')) {
			// Copies that already run keep their node, so a deploy updates a set in place instead of
			// reshuffling it; only missing copies are placed (SCALING §3).
			const planned = planReplicas({
				regions: featureEnabled(this.ctx.config, 'REGIONS'),
				count: spec.replicas,
				memoryMb: spec.memoryMb,
				spread: effectiveSpread(this.ctx, resolvedSpread(spec.placement, placementSpec, clusterConfig.spread)),
				cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
				strategy: scheduling.strategy,
				stack: mode === 'stack',
				reason: 'deploy',
				existing: existing ? copyPlacements(this.ctx, existing) : [],
				...copyCandidateSet(this.ctx, project, spec, existing?.id),
			});
			if (!planned.ok) throw new ValidationError(planned.message, planned.refusals);
			replicas = planned.plan.assignments;
			decision = { ok: true, nodeId: replicas[0]!.nodeId, mode: 'worker', reason: 'Spread replica placement.' };
		} else {
			const baseCandidates = withPortConflicts(this.ctx, nodeCandidates(this.ctx, { excludeWorkloadId: existing?.id }), project.id, spec);
			let candidates = gatewayCrossNode && !pinned
				? baseCandidates.filter((candidate) => nodeHasCapability(this.ctx, candidate.id, ENDPOINTS_GATEWAY_CAPABILITY))
				: baseCandidates;
			// No node can take the container off its database's node: place it next to the database,
			// which is exactly today's behaviour and needs no gateway.
			if (gatewayCrossNode && !pinned && candidates.length === 0) {
				gatewayCrossNode = false;
				crossNode = processCrossNode;
				pinned = attachmentNode(this.ctx, project.id);
				candidates = baseCandidates;
			}
			const request = {
				runtime,
				memoryMb: reservedMemoryMb(spec),
				cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
				edgeNodeId: edgeNodeId(this.ctx),
				candidates,
				spec: placementSpec,
				nearNodeIds: placementSpec?.near ? nearNodeIds(this.ctx, placementSpec.near) : undefined,
				strategy: scheduling.strategy,
			};
			// An app placed by `auto` stays on its node while that node can still take it: a redeploy
			// is not a reason to move, and Rebalance is the tool that is (D214).
			const stay =
				!pinned && project.placement === 'auto' && existing?.nodeId && !existing.movingFromNodeId
					? resolvePlacement({ ...request, requested: existing.nodeId, stayNodeId: existing.nodeId })
					: null;
			decision = stay?.ok
				? { ...stay, reason: 'Auto: staying on its current node.' }
				: resolvePlacement({ ...request, requested: pinned ?? project.placement });
			if (!decision.ok) {
				this.placementRefusals.record({
					at: this.ctx.now(),
					kind: 'app',
					name: project.name,
					orgId: project.orgId,
					memoryMb: request.memoryMb,
					message: decision.message,
					rejections: decision.rejections,
				});
				throw new ValidationError(decision.message, decision.rejections?.length ? decision.rejections : decision.freeByNode);
			}
		}
		// The last word on ports, whichever path chose the node (stay, pinned, spread copies): no two
		// apps hold one loopback port on a node, or one project's host would reach the other (D225).
		for (const nodeId of new Set([decision.nodeId, ...(replicas ?? []).map((replica) => replica.nodeId)])) {
			const conflict = nodePortConflict(this.ctx, project.id, spec, nodeId, nodeName(this.ctx, nodeId));
			if (conflict) throw new ConflictError(conflict);
		}
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) this.ctx.endpoints.reconcile(project.id, decision.nodeId);
		if (runtime === 'function') assertFunctionTarget(this.ctx, decision.nodeId, Boolean(spec.function && functionIsPython(spec.function)));
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS'))
			for (const replica of replicas ?? []) this.ctx.endpoints.reconcile(project.id, replica.nodeId);
		if (spec.runtime === 'process' && spec.engine === 'node')
			for (const nodeId of new Set([decision.nodeId, ...(replicas ?? []).map((replica) => replica.nodeId)]))
				assertNodeEngineTarget(this.ctx, nodeId);
		if (spec.compose) spec = { ...spec, compose: this.assignComposePorts(project, spec.compose, decision.nodeId) };
		if (spec.compose) {
			const primary = primaryComposeRoute(spec.compose);
			spec = { ...spec, port: primary?.hostPort ?? spec.port, healthPath: primary?.healthPath ?? spec.healthPath };
		}
		this.ctx.quota.assertCanAdmitMemory(
			project.orgId,
			project.id,
			Math.max(0, reservedMemoryMb(spec) - (existing?.memoryMb ?? 0)),
		);
		assertRunnerResolvable(this.ctx, project, spec);
		const upstream = upstreamFor(project.id, spec);
		return {
			spec,
			nodeId: decision.nodeId,
			upstream,
			activationVersion: activationVersion(spec, attachmentsVersion(this.ctx, project.id, decision.nodeId, spec.runtime, project.orgId, spec)),
			...(replicas ? { replicas } : {}),
		};
	}

	/**
	 * Give every exposed compose service a stable loopback port on its node. Yoal assigns these
	 * (never the compose file): a host port is host-global, so two stacks on one node must not
	 * collide. An existing port is kept when it is still free, which keeps redeploys quiet.
	 */
	private assignComposePorts(project: ProjectRow, spec: ComposeSpec, nodeId: string): ComposeSpec {
		// Every app port on the node counts, copies and process apps included (D225).
		const used = new Set<number>(nodeAppPortClaims(this.ctx, nodeId, project.id).keys());
		const next = { ...spec, routes: spec.routes.map((route) => ({ ...route })) };
		for (const route of next.routes) {
			let port = route.hostPort;
			if (!port || used.has(port)) {
				port = undefined;
				for (let candidate = COMPOSE_PORT_MIN; candidate <= COMPOSE_PORT_MAX; candidate++)
					if (!used.has(candidate)) {
						port = candidate;
						break;
					}
				if (port === undefined) throw new ValidationError('This node has no free ports left for compose services.');
			}
			route.hostPort = port;
			used.add(port);
		}
		return next;
	}

	/** Persist the project-level spec (validated); placement is still resolved at deploy time. */
	setSpec(principal: Principal, project: ProjectRow, input: WorkloadSpecInput): WorkloadView | null {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const runtime = effectiveRuntime(project);
		if (runtime === 'static')
			throw new ValidationError(
				`Project "${project.slug}" is static. Create it with runtime "process", "container", "function" or "compose" to run a workload.`,
			);
		if (runtime === 'compose' && !featureEnabled(this.ctx.config, 'COMPOSE'))
			throw new ValidationError('Compose stacks are not enabled on this platform (YOAL_FEATURE_COMPOSE).');
		// The digest is Yoal's to set at deploy time (R1); an input never carries one.
		const { imageDigest: _ignored, ...specInput } = input as WorkloadSpecInput & { imageDigest?: string };
		assertReleasePhaseSpec(this.ctx.config, specInput as Partial<WorkloadSpec>, projectSpec(this.ctx, project));
		let spec = workloadSpecSchema.parse({ ...specInput, runtime });
		if (spec.compose)
			spec = {
				...spec,
				memoryMb: composeMemoryMb(spec.compose),
				cpus: composeCpus(spec.compose),
				socketActivation: false,
			};
		assertEnvResolvable(this.ctx, project, spec);
		assertRunnerResolvable(this.ctx, project, spec);
		const reservedPort = appSpecPortProblem(this.ctx, spec) ?? laterPortProblem(this.ctx, project.id, spec);
		if (reservedPort) throw new ValidationError(reservedPort);
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		// A port change applies on the app's current node(s) at once (the row below is re-applied),
		// so it must be free there now, not only at the next deploy (D225).
		if (existing) {
			const here = new Set([existing.nodeId, ...copyPlacements(this.ctx, existing).map((copy) => copy.nodeId)]);
			for (const nodeId of here) {
				if (!nodeId) continue;
				const conflict = nodePortConflict(this.ctx, project.id, spec, nodeId, nodeName(this.ctx, nodeId));
				if (conflict) throw new ConflictError(conflict);
			}
		}
		// The running workload keeps its pinned digest while the image is unchanged, so saving other
		// fields neither restarts it on a moved tag nor drops the pin. A new image runs by tag until
		// the next deploy pins it.
		const runningDigest = existing
			? workloadSpecSchema.safeParse(parseJson<unknown>(existing.specJson, null)).data
			: undefined;
		// The number of copies of a deployed app changes through `scaleCopies`, which places or
		// removes them; writing a new count into the spec alone would leave the rows behind it.
		const wantedReplicas = spec.replicas;
		if (runningDigest && runningDigest.replicas !== wantedReplicas) {
			const kept = workloadSpecSchema.safeParse({ ...spec, replicas: runningDigest.replicas });
			if (kept.success) spec = kept.data;
		}
		const pinnedSpec: WorkloadSpec =
			runningDigest?.imageDigest && runningDigest.image === spec.image
				? { ...spec, imageDigest: runningDigest.imageDigest }
				: spec;
		// The running copy keeps the variable overrides of the environment it was deployed to (D384).
		const liveSpec = existing ? withEnvScope(this.ctx, project, pinnedSpec, liveEnvScope(this.ctx, existing)) : pinnedSpec;
		this.ctx.quota.assertCanAdmitMemory(
			project.orgId,
			project.id,
			Math.max(0, reservedMemoryMb(spec) - (existing?.memoryMb ?? 0)),
		);
		this.ctx.db
			.update(projects)
			.set({ workloadJson: JSON.stringify(spec), updatedAt: this.ctx.now() })
			.where(eq(projects.id, project.id))
			.run();
		if (existing)
			this.ctx.db
				.update(workloads)
				.set({
					specJson: JSON.stringify(liveSpec),
					runtime: storedWorkloadRuntime(spec.runtime),
					runtimeName: spec.runtime,
					memoryMb: reservedMemoryMb(spec),
					cpus: Math.round(spec.cpus),
					// A function's socket is named after the workload id (phase 4), not the project.
					upstream: spec.runtime === 'function' ? upstreamFor(existing.id, spec) : upstreamFor(project.id, spec),
					status: 'pending',
					updatedAt: this.ctx.now(),
				})
				.where(eq(workloads.id, existing.id))
				.run();
		this.ctx.projects.bump(project.orgId);
		if (existing && wantedReplicas !== spec.replicas) this.scaleCopies(requireProject(this.ctx, project.id), wantedReplicas);
		return view(this.ctx, project);
	}

	/**
	 * Replace a project's environment in one step: write any new secret values as project secrets,
	 * then save the plain env and references into the spec. Everything is validated before the
	 * first write, so a refused save creates no secret versions. A running workload restarts with
	 * the result on its next reconcile.
	 */
	async setVariables(principal: Principal, project: ProjectRow, input: WorkloadVariables): Promise<WorkloadView | null> {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const variables = workloadVariablesSchema.parse(input);
		// Adding a name needs `secret:create`, a new value for a live one `secret:update`; all are
		// checked before anything is written.
		for (const secret of variables.newSecrets) this.ctx.secrets.requireWrite(principal, { name: secret.name, projectId: project.id });
		const runtime = effectiveRuntime(project);
		if (runtime === 'static')
			throw new ValidationError(`Project "${project.slug}" is static and has no environment variables.`);
		const current = projectSpec(this.ctx, project);
		if (!current && runtime === 'container')
			throw new ValidationError('Set the container image under Runtime before adding variables.');
		const spec = workloadSpecSchema.parse({
			...(current ?? defaultSpec(this.ctx, project)),
			env: variables.env,
			secrets: variables.secrets,
		});
		const pending = new Set<string>();
		for (const secret of variables.newSecrets) {
			if (pending.has(secret.name)) throw new ValidationError(`Secret ${secret.name} is set more than once.`);
			pending.add(secret.name);
		}
		assertEnvResolvable(this.ctx, project, spec, pending);
		for (const secret of variables.newSecrets) {
			await this.ctx.secrets.set(principal, { name: secret.name, value: secret.value, projectId: project.id });
		}
		return this.setSpec(principal, project, spec);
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
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		if (!existing || liveEnvScope(this.ctx, existing) !== scope) return false;
		const base = projectSpec(this.ctx, project);
		if (!base) return false;
		const live = specOf(this.ctx, project, existing);
		const next = withEnvScope(this.ctx, project, { ...live, env: base.env, secrets: base.secrets }, scope);
		this.ctx.db
			.update(workloads)
			.set({ specJson: JSON.stringify(next), status: 'pending', updatedAt: this.ctx.now() })
			.where(eq(workloads.id, existing.id))
			.run();
		this.ctx.projects.bump(project.orgId);
		return true;
	}

	/** `assertEnvResolvable` for callers outside this service (environment overrides, D384). */
	checkEnvResolvable(project: ProjectRow, spec: WorkloadSpec, pending: Set<string> = new Set()): void {
		assertEnvResolvable(this.ctx, project, spec, pending);
	}

	/** Re-point the workload at an existing deployment (promote/rollback); placement is preserved. */
	syncDeployment(project: ProjectRow, deploymentId: string, options: { auto?: boolean; holdCopies?: boolean } = {}): void {
		const deployment = this.ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
		if (!deployment || !deployment.workloadJson || !deployment.nodeId) return;
		const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(deployment.workloadJson, null));
		if (!parsed.success) return;
		// A promote or rollback restores a release, not a scale: the number of copies is whatever
		// the app runs now, so rolling back never drops capacity that was added since (SCALING §2).
		const live = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		const liveSpec = live ? workloadSpecSchema.safeParse(parseJson<unknown>(live.specJson, null)).data : undefined;
		const scaled = liveSpec ? workloadSpecSchema.safeParse({ ...parsed.data, replicas: liveSpec.replicas }) : null;
		const spec = scaled?.success ? scaled.data : parsed.data;
		this.record(
			project,
			deploymentId,
			{
				spec,
				nodeId: deployment.nodeId,
				upstream: upstreamFor(project.id, spec),
				activationVersion: activationVersion(
					spec,
					attachmentsVersion(this.ctx, project.id, deployment.nodeId, spec.runtime, project.orgId, spec),
				),
			},
			{ keepSpread: true, auto: options.auto, holdCopies: options.holdCopies },
		);
	}

	/** Record the resolved workload for a new deployment (called from DeploymentService). */
	record(
		project: ProjectRow,
		deploymentId: string,
		resolved: ResolvedWorkload,
		/** `auto` marks an automatic rollback: its own failure pauses instead of rolling back again. */
		options: { keepSpread?: boolean; auto?: boolean; holdCopies?: boolean } = {},
	): void {
		const now = this.ctx.now();
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		const id = existing?.id ?? newId('wld_');
		let priorRows = existing
			? this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).all()
			: [];
		const nodesBefore = new Set([...(existing?.nodeId ? [existing.nodeId] : []), ...priorRows.map((row) => row.nodeId)]);
		// The deployment the app actually runs. A surge deploy that is being replaced is undone first:
		// its temporary copy goes, and what counts is what the app's own copy is still on.
		let running = existing?.deploymentId ?? null;
		if (existing?.rolloutSurge) {
			const own = priorRows.find((row) => row.replicaIndex === 0);
			if (own?.deploymentId) running = own.deploymentId;
			this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).run();
			priorRows = [];
		}
		// A release still held behind its release command never ran (H25): the copies run what its
		// rollout came from, or nothing on a first deploy. A deploy on top must hold that, never
		// promote the held release to "what runs", whose migration may still be going or failed.
		if (existing && running === existing.deploymentId && isAwaitingRelease(this.ctx, existing, specOf(this.ctx, project, existing)))
			running = existing.rolloutFromDeploymentId;
		// A promote or rollback keeps the copies where they are; the workload's node is copy 0's.
		const keptFirst = options.keepSpread && !resolved.replicas ? [...priorRows].sort((a, b) => a.replicaIndex - b.replicaIndex)[0] : undefined;
		const values = {
			orgId: project.orgId,
			projectId: project.id,
			deploymentId,
			nodeId: keptFirst?.nodeId ?? resolved.nodeId,
			runtime: storedWorkloadRuntime(resolved.spec.runtime),
			runtimeName: resolved.spec.runtime,
			status: 'pending' as const,
			specJson: JSON.stringify(resolved.spec),
			memoryMb: reservedMemoryMb(resolved.spec),
			cpus: Math.round(resolved.spec.cpus),
			// A function dials a socket named after its workload (phase 4), not after the project, so
			// recompute it once the row id exists. Every other tier keeps the project socket.
			upstream: resolved.spec.runtime === 'function' ? upstreamFor(id, resolved.spec) : resolved.upstream,
			message: null,
			// A deploy decides placement afresh, so it ends any move that was in flight.
			movingFromNodeId: null,
			placementReason: 'deploy',
			rolloutStatus: null as string | null,
			rolloutMessage: null as string | null,
			rolloutStartedAt: null as number | null,
			rolloutFromDeploymentId: null as string | null,
			rolloutSurge: false,
			rolloutAuto: Boolean(options.auto),
			// A person's deploy, promote or rollback supersedes the note an automatic rollback left.
			...(options.auto ? {} : { rollbackNote: null, rollbackAt: null }),
			updatedAt: now,
		};
		if (existing) this.ctx.db.update(workloads).set(values).where(eq(workloads.id, existing.id)).run();
		else
			this.ctx.db
				.insert(workloads)
				.values({ ...values, id, createdAt: now })
				.run();

		// Copies. A fresh plan names every copy (kept ones included); a plan with none means one
		// copy on the workload's node. A promote or rollback (`keepSpread`) leaves them alone.
		let kept = priorRows;
		if (resolved.replicas) kept = writeCopies(this.ctx, id, project.id, priorRows, resolved.replicas, now).kept;
		else if (!options.keepSpread) {
			this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).run();
			kept = [];
		}

		// A new release reaches a set of copies one at a time (SCALING §4): every copy that stays
		// where it is keeps running the previous deployment until the rollout controller reaches it.
		const scheduling = this.ctx.cluster.get().scheduling;
		const changed = running !== null && running !== deploymentId;
		const total = this.ctx.db.select({ id: workloadReplicas.id }).from(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).all().length;
		// A release command gates the rollout (H25, I16): every copy stays on the old release until
		// it succeeds, whichever the scheduling settings say. No surge either: the temporary copy
		// would be the first thing to run the new release.
		const releaseSpec = featureEnabled(this.ctx.config, 'RELEASE_PHASE') ? resolved.spec.release : undefined;
		const gated = Boolean(releaseSpec) && changed && running !== null && kept.length > 0 && copyRelease(this.ctx, running) !== null;
		const rolling = !options.holdCopies && (gated || (changed && total >= 2 && kept.length > 0 && scheduling.rollingDeploys && copyRelease(this.ctx, running) !== null));
		let waiting = 0;
		// A release command that failed before any copy moved reverts the pointers only: its copies
		// are already where they belong, and re-writing them would be a rollout of its own.
		if (!options.holdCopies) {
			for (const row of kept) {
				// Mid-rollout, a copy not yet reached still runs the release before that one.
				const runs = row.deploymentId ?? running;
				const previous = rolling && runs && runs !== deploymentId && copyRelease(this.ctx, runs) !== null ? runs : null;
				if (previous) waiting += 1;
				this.ctx.db
					.update(workloadReplicas)
					.set({
						deploymentId: previous,
						appliedVersion: null,
						...(changed && !previous && runs !== deploymentId ? { status: 'pending' as const } : {}),
						updatedAt: now,
					})
					.where(eq(workloadReplicas.id, row.id))
					.run();
			}
		}
		if (waiting > 0 || (releaseSpec && (changed || running === null) && !options.holdCopies))
			this.ctx.db
				.update(workloads)
				.set({ rolloutStatus: 'rolling', rolloutStartedAt: now, rolloutFromDeploymentId: running })
				.where(eq(workloads.id, id))
				.run();
		else if (!options.holdCopies && changed && total === 0 && existing && scheduling.rollingDeploys && scheduling.surgeDeploys && !releaseSpec)
			this.startSurge(project, { ...existing, ...values, id }, resolved.spec, running!, existing.status === 'running', now);
		// Moving off a release (deploy, promote or rollback) cancels its unstarted command, whether or
		// not the new release has one and whether or not the copies change: a rollback onto the
		// release a held one came from leaves `changed` false, and its migration must still never run
		// after the fact (I16/H25).
		if (existing && existing.deploymentId !== deploymentId && !options.holdCopies)
			this.ctx.releaseCommands.cancelSuperseded(id, deploymentId);
		// Queue the release command (idempotent: the I16 index is the lease). A superseded deploy's
		// unstarted attempt is cancelled so its migrations never run after the fact. A first deploy
		// has no previous release to hold, so its copies are withheld by desired state instead.
		if (releaseSpec && (changed || running === null) && !options.holdCopies) {
			this.ctx.releaseCommands.cancelSuperseded(id, deploymentId);
			this.ctx.releaseCommands.schedule({
				releaseId: deploymentId,
				orgId: project.orgId,
				projectId: project.id,
				workloadId: id,
				spec: releaseSpec,
				createdBy: null,
			});
		}
		// The project's own deploy decides whether it uses the endpoint gateway (HA-PLAN §9).
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) this.ctx.endpoints.recordGatewayMarker(project.id);
		reconcileEndpoints(this.ctx, project.id, nodesBefore);
	}

	/**
	 * Deploy a single-copy HTTP app without a gap (SCALING §4): a temporary second copy starts on
	 * another node on the new release, takes the traffic once it is healthy, and only then is the
	 * app's own copy restarted. The extra copy is removed when the rollout ends. Skipped, leaving
	 * the plain restart in place, when the app is not serving, must stay on its node, or no other
	 * node has room.
	 */
	private startSurge(project: ProjectRow, workload: WorkloadRow, spec: WorkloadSpec, running: string, serving: boolean, now: number): boolean {
		if (!serving || !workload.nodeId || spec.replicas !== 1 || spec.ingress === 'none') return false;
		if (scalingMode(this.ctx, project, { ...spec, replicas: 2 }, workload).mode !== 'spread') return false;
		if (copyRelease(this.ctx, running) === null) return false;
		const planned = planReplicas({
			regions: featureEnabled(this.ctx.config, 'REGIONS'),
			count: 2,
			memoryMb: spec.memoryMb,
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			spread: effectiveSpread(this.ctx, resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
			strategy: this.ctx.cluster.get().scheduling.strategy,
			reason: 'surge',
			existing: [{ index: 0, nodeId: workload.nodeId }],
			candidates: copyCandidates(this.ctx, project, spec, workload.id),
		});
		if (!planned.ok || planned.kept.length !== 1) return false;
		const extra = planned.plan.assignments.find((copy) => copy.index !== 0)!;
		const row = { workloadId: workload.id, projectId: project.id, appliedVersion: null, rolledAt: null, createdAt: now, updatedAt: now };
		this.ctx.db
			.insert(workloadReplicas)
			.values([
				// The app's own copy: still serving, still on the release it was.
				{ ...row, id: newId('wrl_'), nodeId: workload.nodeId, replicaIndex: 0, status: 'running', placementReason: 'deploy', deploymentId: running },
				{ ...row, id: newId('wrl_'), nodeId: extra.nodeId, replicaIndex: extra.index, status: 'pending', placementReason: extra.reason, deploymentId: null },
			])
			.run();
		this.ctx.db
			.update(workloads)
			.set({
				rolloutStatus: 'rolling',
				rolloutStartedAt: now,
				rolloutFromDeploymentId: running,
				rolloutSurge: true,
				// Two copies exist for the length of the rollout, and both nodes must account for theirs.
				memoryMb: spec.memoryMb * 2,
			})
			.where(eq(workloads.id, workload.id))
			.run();
		return true;
	}

	/** A surge deploy is over: the temporary copy goes and the app is one copy on its node again. */
	private endSurge(workload: WorkloadRow, now: number): void {
		const rows = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
		const project = requireProject(this.ctx, workload.projectId);
		this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).run();
		this.ctx.db
			.update(workloads)
			.set({ rolloutSurge: false, memoryMb: reservedMemoryMb(specOf(this.ctx, project, workload)), updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
		reconcileEndpoints(this.ctx, workload.projectId, rows.map((row) => row.nodeId));
		this.ctx.projects.bump(workload.orgId);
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
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		if (!row) throw new NotFoundError('Workload');
		const runner = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null)).data?.runner;
		this.ctx.db.delete(workloads).where(eq(workloads.id, row.id)).run();
		// Registrations are removed from GitHub in the background; the units stop on reconcile.
		void this.ctx.githubRunners.deregisterProject(project, runner);
		this.ctx.db.update(projects).set({ workloadJson: null, updatedAt: this.ctx.now() }).where(eq(projects.id, project.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'workload.remove',
			resource: 'workload',
			resourceId: row.id,
			args: { project: project.slug },
			result: 'ok',
		});
		this.ctx.projects.bump(project.orgId);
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
		const candidates = replicaCandidates(this.ctx, 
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
		this.applyReplicaReports(nodeId, reports, actualStateVersion);
		for (const report of aggregateReplicaReports(reports)) {
			const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, report.id)).get();
			if (!row || row.nodeId !== nodeId) continue;
			const status: WorkloadStatus =
				report.status === 'running' && report.restarts >= 5 ? 'failed' : report.status;
			// A surge move ends here: the new copy is up, so the route follows it and the old node
			// drops its copy on the next pull.
			const arrived = status === 'running' && row.movingFromNodeId !== null;
			if (status === row.status && !arrived) continue;
			// Only a finished move changes what desired state renders (the route follows the copy).
			// The workload's own status is never rendered, so a status step or a health flap is not a
			// new version for every node; copy readiness, which the edge does render, bumps below.
			if (arrived) this.ctx.projects.bump(row.orgId);
			this.ctx.db
				.update(workloads)
				.set({
					...(arrived ? { movingFromNodeId: null } : {}),
					status,
					message: report.restarts >= 5 ? `Restart loop (${report.restarts} restarts)` : row.message,
					updatedAt: this.ctx.now(),
				})
				.where(eq(workloads.id, row.id))
				.run();
		}
	}

	/**
	 * Keep the edge's counter windows for the canary judge (HA-PLAN H25 "Canary"). Only kept while
	 * the release phase is on; sorted by `to` so old windows leave cheaply.
	 */
	recordUpstreamCounters(nodeId: string, counters: readonly UpstreamCounter[]): void {
		if (!featureEnabled(this.ctx.config, 'RELEASE_PHASE')) return;
		for (const counter of counters) this.upstreamCounters.push({ ...counter, nodeId });
		const horizon = this.ctx.now() - UPSTREAM_COUNTER_RETENTION_MS;
		let drop = 0;
		while (drop < this.upstreamCounters.length && this.upstreamCounters[drop]!.to < horizon) drop++;
		if (drop > 0) this.upstreamCounters.splice(0, drop);
		const excess = this.upstreamCounters.length - UPSTREAM_COUNTER_LIMIT;
		if (excess > 0) this.upstreamCounters.splice(0, excess);
	}

	/**
	 * Per-copy status for spread replicas (C4): the failover controller completes a move when the
	 * copy reports `running` from its new node. Only rows placed on the reporting node change.
	 */
	private applyReplicaReports(
		nodeId: string,
		reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
		actualStateVersion?: number,
	): void {
		if (!featureEnabled(this.ctx.config, 'MULTI_NODE_REPLICAS')) return;
		const rows = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.nodeId, nodeId)).all();
		if (rows.length === 0) return;
		const byCopy = new Map(rows.map((row) => [workloadReplicaId(row.workloadId, row.replicaIndex), row]));
		const now = this.ctx.now();
		for (const report of reports) {
			const row = byCopy.get(report.id);
			if (!row) continue;
			// A copy a rollout just restarted: until the node has converged to that change, its report
			// still describes the old unit, and `running` would let the rollout race ahead.
			const awaiting = row.appliedVersion !== null;
			if (awaiting && (actualStateVersion === undefined || actualStateVersion < row.appliedVersion!)) continue;
			const status = report.status === 'running' && report.restarts >= 5 ? 'failed' : report.status;
			// Up or definitely failed: either way the node has answered for the restarted copy.
			const confirmed = awaiting && (status === 'running' || status === 'failed');
			if (status === row.status && !confirmed) continue;
			this.ctx.db
				.update(workloadReplicas)
				.set({ status, ...(confirmed ? { appliedVersion: null } : {}), updatedAt: now })
				.where(eq(workloadReplicas.id, row.id))
				.run();
			// The edge's upstream list holds exactly the copies that are running with nothing pending
			// (desired-state/context.ts). When that flips, every ingress must re-render now, not on the
			// next unrelated change (the M1 kill-node edge bug). Any other status step is not a version.
			const wasReady = row.status === 'running' && row.appliedVersion === null;
			const isReady = status === 'running' && (confirmed || row.appliedVersion === null);
			if (wasReady !== isReady) this.ctx.projects.bump();
		}
	}

	// ------------------------------------------------------------------ rolling deploys (SCALING §4)

	/**
	 * Pause, or roll back, a rollout that never touched a copy (a failed release command) or whose
	 * canary failed. The previous release is known to work, so it comes back by itself once, as a
	 * failed copy does; otherwise every copy stays where it is and a person decides.
	 */
	private failRolloutBeforeOrDuring(
		workload: WorkloadRow,
		project: ProjectRow | null | undefined,
		rows: ReplicaRow[],
		waiting: ReplicaRow[],
		slug: string,
		what: string,
		now: number,
		alerts: Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }>,
		someCopiesMoved = true,
	): void {
		const from = workload.rolloutFromDeploymentId;
		if (project && from && !workload.rolloutAuto && this.ctx.cluster.get().scheduling.autoRollback && copyRelease(this.ctx, from)) {
			const serving = waiting.length > 0 ? 'The app kept serving on the previous release throughout.' : '';
			const detail = `${what} ${slug} was rolled back to its previous release automatically. ${serving}`.trim();
			// Nothing rolled (a failed release command): the copies are already the previous release,
			// so only the pointers move. Otherwise the copies that did roll are brought back by tick.
			if (someCopiesMoved) this.ctx.deployments.revertFailedRelease(project, workload.deploymentId, from, what);
			else this.ctx.deployments.abandonFailedRelease(project, workload.deploymentId, from, what);
			this.ctx.db.update(workloads).set({ rollbackNote: detail, rollbackAt: now }).where(eq(workloads.id, workload.id)).run();
			alerts.push({ key: `rollout:${workload.id}`, title: `${slug}: a failed release was rolled back`, detail, severity: 'warning' });
			return;
		}
		const rest =
			waiting.length > 0
				? `The rollout is paused: ${waiting.length} of ${rows.length} ${waiting.length === 1 ? 'copy still runs' : 'copies still run'} the previous release and ${waiting.length === 1 ? 'keeps' : 'keep'} serving.`
				: 'Every other copy is on the new release.';
		const detail = `${what} ${rest} Roll back, or deploy a fix.`;
		this.ctx.db.update(workloads).set({ rolloutStatus: 'paused', rolloutMessage: detail, updatedAt: now }).where(eq(workloads.id, workload.id)).run();
		alerts.push({ key: `rollout:${workload.id}`, title: `Rollout of ${slug} paused`, detail, severity: 'warning' });
	}

	/** A deployment's canary state, created when its rollout first reaches the canary step. */
	private ensureCanary(
		workload: WorkloadRow,
		spec: WorkloadSpec,
		waiting: ReplicaRow[],
		rows: ReplicaRow[],
		now: number,
	): typeof deploymentCanaries.$inferSelect | null {
		const count = spec.rollout?.canary ?? 0;
		if (count <= 0) return null;
		const existing = this.ctx.db
			.select()
			.from(deploymentCanaries)
			.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
			.get();
		if (existing) return existing;
		const copies = [...(waiting.length > 0 ? waiting : rows)].sort((a, b) => a.replicaIndex - b.replicaIndex).slice(0, count);
		if (copies.length === 0) return null;
		this.ctx.db
			.insert(deploymentCanaries)
			.values({
				deploymentId: workload.deploymentId,
				workloadId: workload.id,
				state: 'soaking',
				canaryCopies: copies.length,
				soakSeconds: spec.rollout!.soakSeconds,
				copiesJson: JSON.stringify(copies.map((copy) => copy.id)),
				startedAt: now,
				updatedAt: now,
			})
			.run();
		return this.ctx.db
			.select()
			.from(deploymentCanaries)
			.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
			.get()!;
	}

	/**
	 * The edge's own counters for the canary copies and the copies still on the previous release,
	 * over the soak window (H25, H28). A window belongs to a copy's node: a remote copy is dialled
	 * as `http://<node address>`, a local one as a socket or loopback address the reporting node
	 * itself serves. p95 across windows is request-weighted: an approximation, chosen so a short
	 * quiet window cannot move it and it never needs ClickHouse.
	 */
	private canarySample(
		project: ProjectRow,
		rows: ReplicaRow[],
		canaryIds: string[],
		from: number,
		now: number,
	): { canary: CanarySample; baseline: CanarySample } {
		const canary = new Set(canaryIds);
		const canaryNodes = new Set(rows.filter((row) => canary.has(row.id)).map((row) => row.nodeId));
		const addressOf = new Map(
			this.ctx.db
				.select({ id: nodes.id, address: nodes.publicAddress })
				.from(nodes)
				.all()
				.flatMap((node) => (node.address ? [[node.address, node.id] as const] : [])),
		);
		const nodeOf = (counter: UpstreamCounter & { nodeId: string }): string => {
			const remote = /^http:\/\/(.+)$/.exec(counter.upstream);
			return (remote ? addressOf.get(remote[1]!) : counter.nodeId) ?? counter.nodeId;
		};
		const windows = this.upstreamCounters.filter(
			(counter) => counter.projectId === project.id && counter.to > from && counter.from < now,
		);
		const aggregate = (selected: typeof windows): CanarySample => {
			let requests = 0;
			let status5xx = 0;
			let weighted = 0;
			for (const window of selected) {
				requests += window.requests;
				status5xx += window.status5xx;
				weighted += window.durationP95Ms * window.requests;
			}
			return { requests, status5xx, durationP95Ms: requests > 0 ? weighted / requests : 0 };
		};
		return {
			canary: aggregate(windows.filter((counter) => canaryNodes.has(nodeOf(counter)))),
			baseline: aggregate(windows.filter((counter) => !canaryNodes.has(nodeOf(counter)))),
		};
	}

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
		const alerts: Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }> = [];
		const timeoutMs = this.ctx.cluster.get().scheduling.rolloutTimeoutSeconds * 1000;
		const rolling = this.ctx.db.select().from(workloads).where(eq(workloads.rolloutStatus, 'rolling')).all();
		for (const workload of rolling) {
			const rows = this.ctx.db
				.select()
				.from(workloadReplicas)
				.where(eq(workloadReplicas.workloadId, workload.id))
				.all()
				.sort((a, b) => a.replicaIndex - b.replicaIndex);
			const project = this.ctx.db.select().from(projects).where(eq(projects.id, workload.projectId)).get();
			// Copies that are not serving anyway go first, so a rollout never takes a healthy copy
			// down while a broken one is still waiting for the fix.
			const waiting = rows
				.filter((row) => row.deploymentId !== null && row.deploymentId !== workload.deploymentId)
				.sort((a, b) => Number(a.status === 'running') - Number(b.status === 'running') || a.replicaIndex - b.replicaIndex);
			const updated = rows.filter((row) => !waiting.includes(row));
			const slug = project?.slug ?? workload.projectId;
			const spec = project ? specOf(this.ctx, project, workload) : null;
			// The release command gates the whole rollout (H25, I16): a failed or expired run fails
			// the deployment before any copy moves; a live one keeps waiting, never starts a copy.
			const gate = spec?.release && featureEnabled(this.ctx.config, 'RELEASE_PHASE') ? this.ctx.releaseCommands.gate(workload.deploymentId) : null;
			if (gate && gate.state !== 'succeeded') {
				if (gate.state === 'failed') {
					const what =
						gate.run.status === 'timeout'
							? `The release command for ${slug} timed out with an unknown outcome, so it is not run again automatically.`
							: `The release command for ${slug} failed${gate.run.exitCode !== null ? ` (exit ${gate.run.exitCode})` : ''}${gate.run.error ? `: ${gate.run.error}` : '.'}`;
					this.failRolloutBeforeOrDuring(workload, project, rows, waiting, slug, what, now, alerts, false);
				}
				continue;
			}
			const overdue = (row: ReplicaRow) => now - (row.rolledAt ?? row.updatedAt) >= timeoutMs;
			// Restarted and not yet confirmed by its node, or placed and not yet up.
			const unsettled = updated.filter((row) => row.appliedVersion !== null || row.status !== 'running');
			const failed = unsettled.find((row) => (row.appliedVersion === null && row.status === 'failed') || overdue(row));
			if (failed) {
				const node = this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, failed.nodeId)).get()?.name ?? failed.nodeId;
				const what =
					failed.status === 'failed' && failed.appliedVersion === null
						? `Copy r${failed.replicaIndex} failed on ${node} with the new release.`
						: `Copy r${failed.replicaIndex} on ${node} did not become healthy within ${Math.round(timeoutMs / 1000)} s.`;
				// The previous release is known to work, so it goes back by itself; once. If the
				// rollback fails too, the problem is not the release, and a person has to look.
				const from = workload.rolloutFromDeploymentId;
				if (project && from && !workload.rolloutAuto && this.ctx.cluster.get().scheduling.autoRollback && copyRelease(this.ctx, from)) {
					const serving = waiting.length > 0 ? 'The app kept serving on the previous release throughout.' : '';
					const detail = `${what} ${slug} was rolled back to its previous release automatically. ${serving}`.trim();
					this.ctx.deployments.revertFailedRelease(project as ProjectRow, workload.deploymentId, from, what);
					this.ctx.db
						.update(workloads)
						.set({ rollbackNote: detail, rollbackAt: now })
						.where(eq(workloads.id, workload.id))
						.run();
					alerts.push({ key: `rollout:${workload.id}`, title: `${slug}: a failed release was rolled back`, detail, severity: 'warning' });
					continue;
				}
				const rest =
					waiting.length > 0
						? `The rollout is paused: ${waiting.length} of ${rows.length} ${waiting.length === 1 ? 'copy still runs' : 'copies still run'} the previous release and ${waiting.length === 1 ? 'keeps' : 'keep'} serving.`
						: 'Every other copy is on the new release.';
				const detail = `${what} ${rest} Roll back, or deploy a fix.`;
				this.ctx.db
					.update(workloads)
					.set({ rolloutStatus: 'paused', rolloutMessage: detail, updatedAt: now })
					.where(eq(workloads.id, workload.id))
					.run();
				alerts.push({ key: `rollout:${workload.id}`, title: `Rollout of ${slug} paused`, detail, severity: 'warning' });
				continue;
			}
			// One at a time: every copy on the new release is confirmed before the next is touched.
			if (unsettled.length > 0) continue;
			// Canary (H25): the first copies roll and soak, judged on the edge's own counters, before
			// any other copy is touched. The soak clock only starts once every canary copy is up.
			const canary = spec ? this.ensureCanary(workload, spec, waiting, rows, now) : null;
			let next: ReplicaRow | undefined = waiting[0];
			if (canary && canary.state === 'soaking') {
				const canaryIds = parseJson<string[]>(canary.copiesJson, []);
				const canaryIdsSet = new Set(canaryIds);
				const canaryRows = rows.filter((row) => canaryIdsSet.has(row.id));
				const canaryWaiting = waiting.filter((row) => canaryIdsSet.has(row.id));
				const canaryUp = canaryRows.length > 0 && canaryRows.every((row) => !waiting.includes(row));
				if (!canaryUp) {
					// Until the last canary copy is serving, every tick restarts the soak clock.
					if (canary.startedAt !== now)
						this.ctx.db
							.update(deploymentCanaries)
							.set({ startedAt: now, updatedAt: now })
							.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
							.run();
					next = canaryWaiting[0];
					if (!next) continue;
				} else if (project && spec?.rollout) {
					const sample = this.canarySample(project, rows, canaryIds, canary.startedAt, now);
					const verdict = judgeCanary({
						rollout: spec.rollout,
						elapsedSeconds: (now - canary.startedAt) / 1000,
						canary: sample.canary,
						baseline: sample.baseline,
					});
					this.ctx.db
						.update(deploymentCanaries)
						.set({
							state: verdict.verdict === 'wait' ? 'soaking' : verdict.verdict === 'pass' ? 'passed' : 'failed',
							sampleJson: JSON.stringify(sample),
							reason: verdict.reason,
							...(verdict.verdict === 'wait' ? {} : { judgedAt: now }),
							updatedAt: now,
						})
						.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
						.run();
					if (verdict.verdict === 'wait') continue;
					if (verdict.verdict === 'fail') {
						this.ctx.projects.bump(workload.orgId);
						// Only the canary copies are on the new release, and they are the ones the judge
						// failed: move the pointers back. Every copy then renders the previous release at
						// once, instead of a second tick still serving the bad canary.
						this.failRolloutBeforeOrDuring(workload, project, rows, waiting, slug, `The canary failed: ${verdict.reason}`, now, alerts, false);
						continue;
					}
					this.ctx.projects.bump(workload.orgId);
					next = waiting[0];
				}
			}
			if (!next) {
				this.ctx.db
					.update(workloads)
					.set({ rolloutStatus: null, rolloutMessage: null, rolloutFromDeploymentId: null, rolloutAuto: false, updatedAt: now })
					.where(eq(workloads.id, workload.id))
					.run();
				if (workload.rolloutSurge) this.endSurge(workload, now);
				continue;
			}
			this.ctx.projects.bump(workload.orgId);
			this.ctx.db
				.update(workloadReplicas)
				.set({
					deploymentId: null,
					status: 'pending',
					// The node must be seen converged to this change before `running` counts.
					appliedVersion: this.ctx.projects.stateVersion(),
					rolledAt: now,
					updatedAt: now,
				})
				.where(eq(workloadReplicas.id, next.id))
				.run();
		}
		return alerts;
	}

	/** Carry on with a paused rollout: the failed copy is retried, then the rest follow. */
	resumeRollout(principal: Principal, project: ProjectRow): void {
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		if (!workload || workload.rolloutStatus !== 'paused') throw new ConflictError(`"${project.slug}" has no paused rollout.`);
		const now = this.ctx.now();
		this.ctx.projects.bump(project.orgId);
		const version = this.ctx.projects.stateVersion();
		for (const row of this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all()) {
			if (row.deploymentId !== null && row.deploymentId !== workload.deploymentId) continue;
			if (row.status === 'running' && row.appliedVersion === null) continue;
			this.ctx.db
				.update(workloadReplicas)
				.set({ status: 'pending', appliedVersion: version, rolledAt: now, updatedAt: now })
				.where(eq(workloadReplicas.id, row.id))
				.run();
		}
		this.ctx.db
			.update(workloads)
			.set({ rolloutStatus: 'rolling', rolloutMessage: null, updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
		// A resumed rollout judges its canary again: a person chose to try it once more.
		this.ctx.db.delete(deploymentCanaries).where(eq(deploymentCanaries.deploymentId, workload.deploymentId)).run();
		this.ctx.audit.record({
			principal,
			action: 'workload.rollout_resume',
			resource: 'workload',
			resourceId: workload.id,
			args: { project: project.slug },
			result: 'ok',
		});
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
		if (effectiveRuntime(project) === 'static') throw new ValidationError(`"${project.slug}" is a static site; the edge serves it, so it has no copies to scale.`);
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get() ?? null;
		const current = workload ? specOf(this.ctx, project, workload) : (projectSpec(this.ctx, project) ?? defaultSpec(this.ctx, project));
		const from = current.replicas;
		const limit = this.ctx.cluster.get().replicas.max;
		if (replicas > limit) throw new ValidationError(`This install allows at most ${limit} replicas per workload.`);
		const check = (count: number): WorkloadSpec => {
			const parsed = workloadSpecSchema.safeParse({ ...current, replicas: count });
			if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'That number of copies is not valid for this app.', parsed.error.issues);
			return parsed.data;
		};
		let next = check(replicas);
		const { mode, blocker } = scalingMode(this.ctx, project, next, workload);
		if (replicas > 1 && mode === 'single') throw new ValidationError(`"${project.slug}" cannot run ${replicas} copies: ${blocker}.`);

		if (workload?.rolloutSurge)
			throw new ConflictError(`"${project.slug}" is in the middle of a deploy. Scale it once the new release is up.`);
		const now = this.ctx.now();
		let added: ReplicaRow[] = [];
		let removed: ReplicaRow[] = [];
		const nodesBefore = new Set(workload ? copyPlacements(this.ctx, workload).map((copy) => copy.nodeId) : []);
		if (workload) {
			const prior = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
			if (mode === 'spread' || mode === 'stack') {
				const plan = (count: number) =>
					planReplicas({
						regions: featureEnabled(this.ctx.config, 'REGIONS'),
						count,
						memoryMb: next.memoryMb,
						cpuMillis: Math.round((next.cpus ?? 1) * 1000),
						spread: effectiveSpread(this.ctx, resolvedSpread(next.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
						strategy: this.ctx.cluster.get().scheduling.strategy,
						stack: mode === 'stack',
						reason: 'scale',
						existing: copyPlacements(this.ctx, workload),
						...copyCandidateSet(this.ctx, project, next, workload.id),
					});
				let planned = plan(replicas);
				if (!planned.ok && options.partial && planned.placeable > from) {
					next = check(planned.placeable);
					planned = plan(planned.placeable);
				}
				if (!planned.ok) throw new ValidationError(planned.message, planned.refusals);
				this.ctx.quota.assertCanAdmitMemory(project.orgId, project.id, Math.max(0, reservedMemoryMb(next) - workload.memoryMb));
				const assignments = planned.plan.assignments;
				// One copy left on the workload's own node needs no row: it is the plain single-copy shape.
				const collapse = assignments.length === 1 && assignments[0]!.index === 0 && assignments[0]!.nodeId === workload.nodeId;
				if (collapse) {
					removed = prior.filter((row) => row.replicaIndex !== 0);
					this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).run();
				} else {
					// A single copy becoming a set keeps running as copy 0: same id, same unit, no restart.
					const seed =
						prior.length === 0
							? copyPlacements(this.ctx, workload).map((copy) => ({ id: newId('wrl_'), workloadId: workload.id, projectId: project.id, nodeId: copy.nodeId, replicaIndex: copy.index, status: workload.status, placementReason: 'deploy', deploymentId: null, appliedVersion: null, rolledAt: null, createdAt: now, updatedAt: now }))
							: [];
					for (const row of seed) this.ctx.db.insert(workloadReplicas).values(row).run();
					const written = writeCopies(this.ctx, workload.id, project.id, [...prior, ...seed], assignments, now);
					added = written.added;
					removed = written.removed;
					const first = assignments[0]!;
					if (first.nodeId !== workload.nodeId)
						this.ctx.db.update(workloads).set({ nodeId: first.nodeId }).where(eq(workloads.id, workload.id)).run();
				}
			} else if (replicas > from) {
				// Every copy shares the app's node, so that node must hold the extra reservation.
				const node = nodeCandidates(this.ctx, { excludeWorkloadId: workload.id }).find((candidate) => candidate.id === workload.nodeId);
				const free = node ? node.sliceMemoryMb - node.reservedMemoryMb : 0;
				if (free < reservedMemoryMb(next))
					throw new ValidationError(
						`${node?.name ?? 'Its node'} has ${Math.max(0, free)} MB free, but ${replicas} copies reserve ${reservedMemoryMb(next)} MB${blocker ? `. They cannot use another node because ${blocker}` : ''}.`,
					);
				this.ctx.quota.assertCanAdmitMemory(project.orgId, project.id, Math.max(0, reservedMemoryMb(next) - workload.memoryMb));
			}
			this.ctx.db
				.update(workloads)
				.set({ specJson: JSON.stringify(next), memoryMb: reservedMemoryMb(next), updatedAt: now })
				.where(eq(workloads.id, workload.id))
				.run();
		}
		// The configured spec too, so the next deploy plans the same number of copies.
		const configured = projectSpec(this.ctx, project);
		if (configured) {
			const saved = workloadSpecSchema.safeParse({ ...configured, replicas: next.replicas });
			if (saved.success)
				this.ctx.db.update(projects).set({ workloadJson: JSON.stringify(saved.data), updatedAt: now }).where(eq(projects.id, project.id)).run();
		}
		if (workload) reconcileEndpoints(this.ctx, project.id, nodesBefore);
		this.ctx.projects.bump(project.orgId);
		const brief = (row: ReplicaRow) => ({ index: row.replicaIndex, nodeId: row.nodeId });
		return { from, to: next.replicas, added: added.map(brief), removed: removed.map(brief) };
	}

	/** How many copies this fleet could run right now, counting the ones that already do. */
	scaleCapacity(project: ProjectRow, workload: WorkloadRow | null, spec: WorkloadSpec): number {
		const limit = this.ctx.cluster.get().replicas.max;
		const { mode } = scalingMode(this.ctx, project, { ...spec, replicas: 2 }, workload);
		if (mode === 'single') return 1;
		if (mode === 'node') {
			const node = nodeCandidates(this.ctx, { excludeWorkloadId: workload?.id }).find((candidate) => candidate.id === workload?.nodeId);
			if (!node || spec.memoryMb <= 0) return limit;
			return Math.max(1, Math.min(limit, Math.floor((node.sliceMemoryMb - node.reservedMemoryMb) / spec.memoryMb)));
		}
		const planned = planReplicas({
			regions: featureEnabled(this.ctx.config, 'REGIONS'),
			count: limit,
			memoryMb: spec.memoryMb,
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			spread: effectiveSpread(this.ctx, resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
			stack: mode === 'stack',
			existing: workload ? copyPlacements(this.ctx, workload) : [],
			candidates: copyCandidates(this.ctx, project, spec, workload?.id),
		});
		return Math.max(1, planned.ok ? limit : planned.placeable);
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
