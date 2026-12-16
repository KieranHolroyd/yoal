import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { deploymentCanaries, deployments, nodes, projects, releases, workloadReplicas, workloads } from '@yoal/db';
import {
	RUN_LEASES_CAPABILITY,
	resolvedSpread,
	placementSpread,
	DEFAULT_REGION,
	type ReplicaSpread,
	ENDPOINTS_GATEWAY_CAPABILITY,
	type CanarySample,
	type ImagePrePull,
	type UpstreamCounter,
	type ScalingMode,
	githubRunnerSecretNames,
	githubRunnerTarget,
	orgNetworkName,
	parseWorkloadReplicaId,
	pinnedImageReference,
	idleStopApplies,
	functionIsPython,
	FUNCTIONS_PYTHON_CAPABILITY,
	BUN_DEFAULT_COMMAND,
	PROCESS_NODE_CAPABILITY,
	STORAGE_STS_CAPABILITY,
	WORKLOAD_IDENTITY_AUDIENCE,
	WORKLOAD_IDENTITY_CAPABILITY,
	WORKLOAD_IDENTITY_MOUNT_PATH,
	WORKLOAD_IDENTITY_TOKEN_ENV,
	WORKLOAD_IDENTITY_URL_ENV,
	workloadEnvIssues,
	workloadIdentityUrl,
	composeSpecSchema,
	type ComposeRoute,
	type ComposeSpec,
	type GithubRunnerPoolView,
	workloadReplicaId,
	workloadSpecSchema,
	placementSpecSchema,
	workloadVariablesSchema,
	type NodeCapacityView,
	type CapacityConsumerView,
	type CapacityOverviewView,
	type Principal,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadIdentityResponse,
	type WorkloadRuntime,
	type WorkloadSpec,
	type WorkloadSpecInput,
	type WorkloadStatus,
	type WorkloadVariables,
	type WorkloadView,
	type WorkloadReplica,
	type ReplicaRefusal,
	applyEnvOverrides,
	type EnvScope,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import { assertReleasePhaseSpec } from './release-phase-gate.ts';
import { judgeCanary, CANARY_MIN_REQUESTS } from './canary-judge.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { matchingPlacementSpec, resolvePlacement, schedulingBlocker, type PlacementCandidate } from './placement.ts';
import { appSpecPortProblem, laterPortProblem, nodeAppPortClaims, nodePortConflict } from './host-ports.ts';
import { planReplicas } from './replicas.ts';
import type { BalanceNode, BalanceUnit } from './rebalance.ts';
import { effectiveRuntime, storedRuntime, workloadRuntimeOf } from './runtime-tier.ts';
import { workloadGetsIdentity } from './iam/workload-identity.ts';
import { parseJson, newId, sha256Hex } from './util.ts';
import { nodeDiskFreeBytes } from './app-volumes.ts';
import type { ProjectRow } from './projects.ts';
import { PlacementRefusalLog } from './placement-refusals.ts';
import { capacityConsumers, capacityFleet } from './capacity-overview.ts';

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

const ACTIVE_STATUSES: WorkloadStatus[] = ['pending', 'starting', 'running'];

/**
 * How long the edge's per-upstream counter windows are kept in memory for a canary judge. A soak is
 * at most an hour (`rolloutSpecSchema`), and the judge only reads a window that begins at the
 * canary's settle time; the control plane losing a window makes it wait for the next heartbeat.
 */
const UPSTREAM_COUNTER_RETENTION_MS = 2 * 60 * 60 * 1000;
/** Most windows kept across all projects, so a large fleet cannot grow this without bound. */
const UPSTREAM_COUNTER_LIMIT = 20_000;

/** Seconds between a lease running out on a node and the fleet starting the worker elsewhere, at least. */
export const RUN_LEASE_MARGIN_SECONDS = 30;

/**
 * Loopback ports Yoal assigns to compose services (Caddy dials one per exposed service). The
 * range is deliberately above the managed-service ranges so a stack never steals a database,
 * broker or storage port. Ports are stable for a service until the stack changes.
 */
const COMPOSE_PORT_MIN = 30_000;
const COMPOSE_PORT_MAX = 39_999;

export interface ResolvedWorkload {
	spec: WorkloadSpec;
	nodeId: string;
	upstream: string;
	activationVersion: string;
	/** Multi-node replica assignments when the feature flag is on (C4). */
	replicas?: WorkloadReplica[];
}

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
		const raw = parseJson<unknown>(project.workloadJson, null);
		if (raw) return workloadSpecSchema.parse(raw);
		return null;
	}

	defaultSpec(project: ProjectRow): WorkloadSpec {
		const runtime = effectiveRuntime(project);
		if (runtime === 'static') throw new ValidationError('Static projects have no workload spec.');
		// A function has no sensible default: the manifest is the program (D110).
		if (runtime === 'function')
			throw new ValidationError(
				`Project "${project.slug}" needs a yoal-function.json bundle before it can deploy.`,
			);
		if (runtime === 'compose')
			throw new ValidationError(
				`Project "${project.slug}" needs a docker-compose file before it can deploy.`,
			);
		if (runtime === 'container')
			throw new ValidationError(
				`Project "${project.slug}" needs a workload spec with an image before it can deploy.`,
			);
		return workloadSpecSchema.parse({ runtime, command: ['bun', 'run', 'start'] });
	}

	/** The spec a deployed workload runs now (as opposed to `projectSpec`, which the next deploy uses). */
	liveSpec(project: ProjectRow, row: WorkloadRow): WorkloadSpec {
		return this.specOf(project, row);
	}

	private specOf(project: ProjectRow, row: WorkloadRow): WorkloadSpec {
		const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null));
		if (!parsed.success) throw new ValidationError(`Workload spec for "${project.slug}" is invalid.`);
		return parsed.data;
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
				...(this.projectSpec(project) ?? this.defaultSpec(project)),
				...input,
				runtime: runtime === 'static' ? (input?.runtime ?? 'process') : runtime,
			}),
		);
		if (options.envScope) spec = this.withEnvScope(project, spec, options.envScope);
		if (runtime === 'static')
			throw new ValidationError(
				`Project "${project.slug}" is static. Create it with runtime "process", "container", "function" or "compose" to run a workload.`,
			);
		if (runtime === 'function' && !featureEnabled(this.ctx.config, 'FUNCTIONS'))
			throw new ValidationError('Functions are not enabled on this platform (YOAL_FEATURE_FUNCTIONS).');
		if (input) assertReleasePhaseSpec(this.ctx.config, input, this.projectSpec(project));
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
		let gatewayCrossNode = this.gatewayCrossNode(project, spec);
		let crossNode = processCrossNode || gatewayCrossNode;
		let pinned = crossNode
			? gatewayCrossNode
				? (this.ctx.storage.requiredNode(project.id) ?? this.ctx.brokers.requiredNode(project.id))
				: this.ctx.brokers.requiredNode(project.id)
			: this.attachmentNode(project.id);
		// A node without the capability cannot run a container off its provider's node. Fall back to
		// today's same-node placement for that node instead of handing it fields it would ignore.
		if (gatewayCrossNode && pinned && !this.nodeHasCapability(pinned, ENDPOINTS_GATEWAY_CAPABILITY)) {
			gatewayCrossNode = false;
			crossNode = processCrossNode;
			pinned = this.attachmentNode(project.id);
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
		const { mode, blocker } = this.scalingMode(project, spec, existing);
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
				spread: this.effectiveSpread(resolvedSpread(spec.placement, placementSpec, clusterConfig.spread)),
				cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
				strategy: scheduling.strategy,
				stack: mode === 'stack',
				reason: 'deploy',
				existing: existing ? this.copyPlacements(existing) : [],
				...this.copyCandidateSet(project, spec, existing?.id),
			});
			if (!planned.ok) throw new ValidationError(planned.message, planned.refusals);
			replicas = planned.plan.assignments;
			decision = { ok: true, nodeId: replicas[0]!.nodeId, mode: 'worker', reason: 'Spread replica placement.' };
		} else {
			const baseCandidates = this.withPortConflicts(this.candidates({ excludeWorkloadId: existing?.id }), project.id, spec);
			let candidates = gatewayCrossNode && !pinned
				? baseCandidates.filter((candidate) => this.nodeHasCapability(candidate.id, ENDPOINTS_GATEWAY_CAPABILITY))
				: baseCandidates;
			// No node can take the container off its database's node: place it next to the database,
			// which is exactly today's behaviour and needs no gateway.
			if (gatewayCrossNode && !pinned && candidates.length === 0) {
				gatewayCrossNode = false;
				crossNode = processCrossNode;
				pinned = this.attachmentNode(project.id);
				candidates = baseCandidates;
			}
			const request = {
				runtime,
				memoryMb: reservedMemoryMb(spec),
				cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
				edgeNodeId: this.edgeNodeId(),
				candidates,
				spec: placementSpec,
				nearNodeIds: placementSpec?.near ? this.nearNodeIds(placementSpec.near) : undefined,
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
			const conflict = nodePortConflict(this.ctx, project.id, spec, nodeId, this.nodeName(nodeId));
			if (conflict) throw new ConflictError(conflict);
		}
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) this.ctx.endpoints.reconcile(project.id, decision.nodeId);
		if (runtime === 'function') this.assertFunctionTarget(decision.nodeId, Boolean(spec.function && functionIsPython(spec.function)));
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS'))
			for (const replica of replicas ?? []) this.ctx.endpoints.reconcile(project.id, replica.nodeId);
		if (spec.runtime === 'process' && spec.engine === 'node')
			for (const nodeId of new Set([decision.nodeId, ...(replicas ?? []).map((replica) => replica.nodeId)]))
				this.assertNodeEngineTarget(nodeId);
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
		this.assertRunnerResolvable(project, spec);
		const upstream = upstreamFor(project.id, spec);
		return {
			spec,
			nodeId: decision.nodeId,
			upstream,
			activationVersion: activationVersion(spec, this.attachmentsVersion(project.id, decision.nodeId, spec.runtime, project.orgId, spec)),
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
		assertReleasePhaseSpec(this.ctx.config, specInput as Partial<WorkloadSpec>, this.projectSpec(project));
		let spec = workloadSpecSchema.parse({ ...specInput, runtime });
		if (spec.compose)
			spec = {
				...spec,
				memoryMb: composeMemoryMb(spec.compose),
				cpus: composeCpus(spec.compose),
				socketActivation: false,
			};
		this.assertEnvResolvable(project, spec);
		this.assertRunnerResolvable(project, spec);
		const reservedPort = appSpecPortProblem(this.ctx, spec) ?? laterPortProblem(this.ctx, project.id, spec);
		if (reservedPort) throw new ValidationError(reservedPort);
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		// A port change applies on the app's current node(s) at once (the row below is re-applied),
		// so it must be free there now, not only at the next deploy (D225).
		if (existing) {
			const here = new Set([existing.nodeId, ...this.copyPlacements(existing).map((copy) => copy.nodeId)]);
			for (const nodeId of here) {
				if (!nodeId) continue;
				const conflict = nodePortConflict(this.ctx, project.id, spec, nodeId, this.nodeName(nodeId));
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
		const liveSpec = existing ? this.withEnvScope(project, pinnedSpec, this.liveEnvScope(existing)) : pinnedSpec;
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
		if (existing && wantedReplicas !== spec.replicas) this.scaleCopies(this.requireProject(project.id), wantedReplicas);
		return this.view(project);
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
		const current = this.projectSpec(project);
		if (!current && runtime === 'container')
			throw new ValidationError('Set the container image under Runtime before adding variables.');
		const spec = workloadSpecSchema.parse({
			...(current ?? this.defaultSpec(project)),
			env: variables.env,
			secrets: variables.secrets,
		});
		const pending = new Set<string>();
		for (const secret of variables.newSecrets) {
			if (pending.has(secret.name)) throw new ValidationError(`Secret ${secret.name} is set more than once.`);
			pending.add(secret.name);
		}
		this.assertEnvResolvable(project, spec, pending);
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
		if (scope === 'production' || spec.runtime === 'function') return spec;
		const overrides = this.ctx.environments.overridesFor(project, scope);
		if (!overrides) return spec;
		const merged = applyEnvOverrides({ env: spec.env, secrets: spec.secrets }, overrides);
		if (merged.env === spec.env && merged.secrets === spec.secrets) return spec;
		return { ...spec, env: merged.env, secrets: merged.secrets };
	}

	/** The scope whose overrides the running deployment was created with; older rows read as the base. */
	liveEnvScope(row: Pick<WorkloadRow, 'deploymentId'>): EnvScope {
		if (!row.deploymentId) return 'production';
		const deployment = this.ctx.db
			.select({ envScope: deployments.envScope })
			.from(deployments)
			.where(eq(deployments.id, row.deploymentId))
			.get();
		return (deployment?.envScope as EnvScope | null | undefined) ?? 'production';
	}

	/**
	 * D384: after a scope's overrides change, a running app deployed to that scope restarts with the
	 * new variables on its next reconcile, exactly as a save of the base variables does. Only env and
	 * secret references are replaced; the rest of the live spec stays.
	 */
	refreshLiveEnv(project: ProjectRow, scope: EnvScope): boolean {
		const existing = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		if (!existing || this.liveEnvScope(existing) !== scope) return false;
		const base = this.projectSpec(project);
		if (!base) return false;
		const live = this.specOf(project, existing);
		const next = this.withEnvScope(project, { ...live, env: base.env, secrets: base.secrets }, scope);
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
		this.assertEnvResolvable(project, spec, pending);
	}

	/**
	 * Refuse a spec whose variables clash or whose secret references cannot resolve for this
	 * project. Activation skips a missing secret, so without this the app would start without it.
	 */
	private assertEnvResolvable(project: ProjectRow, spec: WorkloadSpec, pending: Set<string> = new Set()): void {
		const issues = workloadEnvIssues(spec);
		const check = (name: string) => {
			const resolved = this.ctx.secrets.resolve(project.orgId, project.id, name);
			if (!resolved) issues.push(`Secret ${name} does not exist for this project or the organisation.`);
		};
		for (const ref of spec.secrets) {
			if (pending.has(ref.name) && ref.version === undefined) continue;
			const resolved = this.ctx.secrets.resolve(project.orgId, project.id, ref.name);
			if (!resolved) issues.push(`Secret ${ref.name} does not exist for this project or the organisation.`);
			else if (ref.version !== undefined && !resolved.versions.includes(ref.version))
				issues.push(`Secret ${ref.name} has no version ${ref.version}.`);
		}
		// Compose services name their own secrets; the value is shared at the project level.
		for (const service of spec.compose?.services ?? [])
			for (const name of service.secrets) if (!pending.has(name)) check(name);
		if (issues.length > 0) throw new ValidationError(issues.join(' '), issues);
	}

	/**
	 * A runner's GitHub credential is read by the control plane only, so it is not in
	 * `spec.secrets`; check it resolves here or the pool would fail at its first activation.
	 */
	private assertRunnerResolvable(project: ProjectRow, spec: WorkloadSpec): void {
		if (!spec.runner) return;
		if (spec.runner.auth.method === 'installation') {
			if (!this.ctx.githubApp.hasInstallationFor(project.orgId, spec.runner.owner))
				throw new ValidationError(
					`Yoal's GitHub App is not installed on ${spec.runner.owner} for this organisation. Install it from Settings → GitHub, or use a token.`,
				);
			return;
		}
		const missing = githubRunnerSecretNames(spec.runner).filter(
			(name) => !this.ctx.secrets.resolve(project.orgId, project.id, name),
		);
		if (missing.length > 0)
			throw new ValidationError(
				`Runner credential secret ${missing.join(', ')} does not exist. Create it before deploying.`,
				missing.map((name) => `Secret ${name} does not exist.`),
			);
	}

	/**
	 * A function runs on workerd, which only an agent that advertised `functions` in its heartbeat
	 * can render (D110). Refuse the deploy instead of leaving the app pending forever.
	 */
	private assertFunctionTarget(nodeId: string, python = false): void {
		const node = this.ctx.db
			.select({ name: nodes.name, capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.where(eq(nodes.id, nodeId))
			.get();
		const capabilities = nodeCapabilities(node?.capabilitiesJson ?? null);
		if (!node || !capabilities.includes('functions'))
			throw new ValidationError(
				`Node "${node?.name ?? nodeId}" does not support functions; update the node's agent first.`,
			);
		// A Python host loads Pyodide from the node's warmed cache, never from the internet (D121).
		if (python && !capabilities.includes(FUNCTIONS_PYTHON_CAPABILITY))
			throw new ValidationError(
				`Node "${node.name}" cannot run Python functions yet: its Pyodide cache is not installed. Run \`sudo bun /opt/yoal/current/repo/scripts/install/pyodide.ts\` on the node (or upgrade it), then deploy again.`,
			);
	}

	/**
	 * A Node.js process app runs on the node's pinned Node (D125), which the agent advertises as
	 * `process-node`. Refuse the deploy instead of crash-looping a unit with no `node` on its PATH.
	 */
	private assertNodeEngineTarget(nodeId: string): void {
		const node = this.ctx.db
			.select({ name: nodes.name, capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.where(eq(nodes.id, nodeId))
			.get();
		if (node && nodeCapabilities(node.capabilitiesJson).includes(PROCESS_NODE_CAPABILITY)) return;
		throw new ValidationError(
			`Node "${node?.name ?? nodeId}" cannot run Node.js apps yet: its pinned Node.js is not installed. Run \`sudo bun /opt/yoal/current/repo/scripts/install/node.ts\` on the node (or upgrade it), then deploy again.`,
		);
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
					this.attachmentsVersion(project.id, deployment.nodeId, spec.runtime, project.orgId, spec),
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
		if (existing && running === existing.deploymentId && this.awaitingRelease(existing, this.specOf(project, existing)))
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
		if (resolved.replicas) kept = this.writeCopies(id, project.id, priorRows, resolved.replicas, now).kept;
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
		const gated = Boolean(releaseSpec) && changed && running !== null && kept.length > 0 && this.copyRelease(running) !== null;
		const rolling = !options.holdCopies && (gated || (changed && total >= 2 && kept.length > 0 && scheduling.rollingDeploys && this.copyRelease(running) !== null));
		let waiting = 0;
		// A release command that failed before any copy moved reverts the pointers only: its copies
		// are already where they belong, and re-writing them would be a rollout of its own.
		if (!options.holdCopies) {
			for (const row of kept) {
				// Mid-rollout, a copy not yet reached still runs the release before that one.
				const runs = row.deploymentId ?? running;
				const previous = rolling && runs && runs !== deploymentId && this.copyRelease(runs) !== null ? runs : null;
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
		this.reconcileEndpoints(project.id, nodesBefore);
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
		if (this.scalingMode(project, { ...spec, replicas: 2 }, workload).mode !== 'spread') return false;
		if (this.copyRelease(running) === null) return false;
		const planned = planReplicas({
			regions: featureEnabled(this.ctx.config, 'REGIONS'),
			count: 2,
			memoryMb: spec.memoryMb,
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			spread: this.effectiveSpread(resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
			strategy: this.ctx.cluster.get().scheduling.strategy,
			reason: 'surge',
			existing: [{ index: 0, nodeId: workload.nodeId }],
			candidates: this.copyCandidates(project, spec, workload.id),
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
		const project = this.requireProject(workload.projectId);
		this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).run();
		this.ctx.db
			.update(workloads)
			.set({ rolloutSurge: false, memoryMb: reservedMemoryMb(this.specOf(project, workload)), updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
		this.reconcileEndpoints(workload.projectId, rows.map((row) => row.nodeId));
		this.ctx.projects.bump(workload.orgId);
	}

	/**
	 * Make the copy rows match a plan: a copy whose node is unchanged is left exactly as it is,
	 * one that moved or is new starts `pending`, and one the plan dropped is deleted.
	 */
	private writeCopies(
		workloadId: string,
		projectId: string,
		prior: ReplicaRow[],
		assignments: WorkloadReplica[],
		now: number,
	): { kept: ReplicaRow[]; added: ReplicaRow[]; removed: ReplicaRow[] } {
		const kept: ReplicaRow[] = [];
		const added: ReplicaRow[] = [];
		const wanted = new Set(assignments.map((copy) => copy.index));
		const removed = prior.filter((row) => !wanted.has(row.replicaIndex));
		for (const row of removed) this.ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.id, row.id)).run();
		for (const copy of assignments) {
			const row = prior.find((entry) => entry.replicaIndex === copy.index);
			if (row && row.nodeId === copy.nodeId) {
				kept.push(row);
				continue;
			}
			const values = {
				nodeId: copy.nodeId,
				status: 'pending' as const,
				placementReason: copy.reason,
				deploymentId: null,
				appliedVersion: null,
				updatedAt: now,
			};
			if (row) {
				this.ctx.db.update(workloadReplicas).set(values).where(eq(workloadReplicas.id, row.id)).run();
				added.push({ ...row, ...values });
			} else {
				const fresh = { id: newId('wrl_'), workloadId, projectId, replicaIndex: copy.index, createdAt: now, rolledAt: null, ...values };
				this.ctx.db.insert(workloadReplicas).values(fresh).run();
				added.push(fresh);
			}
		}
		return { kept, added, removed };
	}

	/** Where a workload's copies are now: its rows, or its one node when it has none. */
	/** The nodes a workload's copies hold now, by id; empty when it is gone. */
	private copyPlacementsById(workloadId: string): string[] {
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		return row ? this.copyPlacements(row).map((copy) => copy.nodeId) : [];
	}

	private copyPlacements(workload: WorkloadRow): Array<{ index: number; nodeId: string }> {
		const rows = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
		if (rows.length > 0) return rows.map((row) => ({ index: row.replicaIndex, nodeId: row.nodeId }));
		if (!workload.nodeId) return [];
		// Without rows every copy shares the workload's node: one copy, or an older same-node set
		// (D90) whose copies should stay put when the app is next scaled or deployed.
		const replicas = workloadSpecSchema.safeParse(parseJson<unknown>(workload.specJson, null)).data?.replicas ?? 1;
		return Array.from({ length: Math.max(1, replicas) }, (_, index) => ({ index, nodeId: workload.nodeId! }));
	}

	/** Nodes that may hold a copy of this app: compute nodes that match its placement and can run it. */
	private copyCandidates(project: ProjectRow, spec: WorkloadSpec, excludeWorkloadId?: string) {
		return this.copyCandidateSet(project, spec, excludeWorkloadId).candidates;
	}

	/**
	 * `copyCandidates` plus every online compute node it left out and why, for `planReplicas`'
	 * `excluded`: a refused deploy then names the port, runtime or placement rule that blocked each
	 * node rather than "no node is online".
	 */
	private copyCandidateSet(project: ProjectRow, spec: WorkloadSpec, excludeWorkloadId?: string) {
		const all = this.candidates({ excludeWorkloadId });
		const placementSpec = placementSpecFor(project);
		const matching = placementSpec ? matchingPlacementSpec(all, placementSpec) : all;
		const matched = new Set(matching.map((candidate) => candidate.id));
		const gateway = this.gatewayCrossNode(project, spec);
		// Only online compute nodes are worth naming: the planner reports offline ones itself, and a
		// node without the compute role never runs apps.
		const reportable = new Set(
			this.replicaCandidates(all)
				.filter((candidate) => candidate.status === 'online')
				.map((candidate) => candidate.id),
		);
		const excluded: ReplicaRefusal[] = [];
		const refuse = (candidate: PlacementCandidate, reason: string) => {
			if (reportable.has(candidate.id)) excluded.push({ nodeId: candidate.id, name: candidate.name, reason });
		};
		for (const candidate of all) if (!matched.has(candidate.id)) refuse(candidate, "outside the project's placement rule");
		// Maintenance and untolerated NoSchedule taints take no new copy (D452, D454); a copy that
		// already runs there keeps its node through `existing`.
		const keepNodes = new Set(excludeWorkloadId ? this.copyPlacementsById(excludeWorkloadId) : []);
		const kept = matching.filter((candidate) => {
			const blocker =
				(keepNodes.has(candidate.id) ? null : schedulingBlocker(candidate, placementSpec?.tolerations)) ??
				this.hostBlocker(candidate.id, spec, project.id, candidate.name) ??
				(gateway && !this.nodeHasCapability(candidate.id, ENDPOINTS_GATEWAY_CAPABILITY) ? 'its agent has no endpoint gateway' : null);
			if (blocker) refuse(candidate, blocker);
			return blocker === null;
		});
		return { candidates: this.replicaCandidates(kept), excluded };
	}

	/** A deployment a copy can still run: active, with its release and the spec it was made with. */
	private copyRelease(deploymentId: string | null): { deployment: typeof deployments.$inferSelect; spec: WorkloadSpec } | null {
		if (!deploymentId) return null;
		const deployment = this.ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
		if (!deployment || deployment.status !== 'active' || !deployment.workloadJson) return null;
		const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(deployment.workloadJson, null));
		return parsed.success ? { deployment, spec: withEngineCommand(parsed.data) } : null;
	}

	/**
	 * Keep each node's loopback service endpoints in step with the copies it holds: every node
	 * that now runs the project gets its endpoints, every node that stopped has them freed (C2).
	 */
	private reconcileEndpoints(projectId: string, nodesBefore: Iterable<string>): void {
		if (!featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) return;
		const workload = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, projectId)).get();
		const now = new Set(workload ? this.copyPlacements(workload).map((copy) => copy.nodeId) : []);
		if (workload?.movingFromNodeId) now.add(workload.movingFromNodeId);
		for (const nodeId of now) this.ctx.endpoints.reconcile(projectId, nodeId);
		for (const nodeId of nodesBefore) if (!now.has(nodeId)) this.ctx.endpoints.reconcile(null, nodeId);
	}

	/**
	 * How this app's copies may be placed (SCALING §2), and what stops it being placed more freely.
	 * `spread` and `stack` put copies on several nodes; `node` keeps them all on the app's one node;
	 * `single` means one copy only.
	 */
	scalingMode(project: ProjectRow, spec: WorkloadSpec, workload: WorkloadRow | null): { mode: ScalingMode; blocker: string | null } {
		if (spec.runtime === 'function' || spec.runner) return { mode: 'node', blocker: null };
		if (spec.runtime === 'compose') return { mode: 'single', blocker: 'a compose stack runs as one unit; scale a service inside the compose file instead' };
		const worker = spec.ingress === 'none';
		const pin = this.nodePin(project, spec, workload);
		const multiNode = featureEnabled(this.ctx.config, 'MULTI_NODE_REPLICAS');
		if (worker) return pin || !multiNode ? { mode: 'node', blocker: pin } : { mode: 'stack', blocker: null };
		// An HTTP copy owns its node's port or socket, so a second copy needs a second node.
		if (!multiNode) return { mode: 'single', blocker: 'copies on several nodes are turned off on this install (YOAL_FEATURE_MULTI_NODE_REPLICAS)' };
		if (pin) return { mode: 'single', blocker: `an HTTP app runs one copy per node, and this one must stay on its node because ${pin}` };
		return { mode: 'spread', blocker: null };
	}

	/** Whether a container app may leave its database's node through endpoint gateways (H24). */
	private gatewayCrossNode(project: ProjectRow, spec: WorkloadSpec): boolean {
		if (!featureEnabled(this.ctx.config, 'ENDPOINTS_GATEWAY') || !featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS'))
			return false;
		if (spec.runtime !== 'container') return false;
		try {
			return this.ctx.databases.requiredNode(project.id) !== null;
		} catch {
			return false;
		}
	}

	/** Why every copy of this app must share one node; null when copies may run on several. */
	private nodePin(project: ProjectRow, spec: WorkloadSpec, workload: WorkloadRow | null): string | null {
		if (project.placement !== 'auto')
			return project.placement === 'edge' ? 'its placement pins it to the edge' : 'its placement names one node (set it to auto to scale across nodes)';
		if (placementSpecFor(project)?.node) return 'its placement constraints name one node';
		if (spec.data) return 'it keeps a persistent data directory on that node';
		if (workload && this.ctx.appVolumes.mountsForWorkload(workload.id).length > 0) return 'its app volumes live on that node';
		if (featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') && spec.runtime === 'process')
			return this.ctx.brokers.requiredNode(project.id) ? 'its message broker is only reachable on that node (D111)' : null;
		if (this.gatewayCrossNode(project, spec))
			// A private share and a broker still have no endpoint; a database does.
			return this.ctx.storage.requiredNode(project.id)
				? 'its private storage lives on that node'
				: this.ctx.brokers.requiredNode(project.id)
					? 'its message broker is only reachable on that node (D111)'
					: null;
		try {
			return this.attachmentNode(project.id) ? 'it runs next to its attached database, storage or broker (D56)' : null;
		} catch {
			return 'its attachments live on different nodes';
		}
	}

	view(project: ProjectRow): WorkloadView | null {
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		return row ? this.toView(project, row) : null;
	}

	get(principal: Principal, project: ProjectRow): WorkloadView | null {
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		return this.view(project);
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
		if (!this.ctx.platformIam.canView(principal)) throw new CoreError('forbidden', 'Platform admin permission required.', 403);
		return this.capacityInternal();
	}

	capacityInternal(): NodeCapacityView[] {
		const reserved = this.reservedByNode();
		const reservedCpu = this.reservedCpuByNode();
		const reservedDisk = this.ctx.appVolumes.reservedDiskByNode();
		const workloadCounts = this.countByNode();
		const databaseCounts = this.ctx.databases.countByNode();
		const storageCounts = this.ctx.storage.countByNode();
		const brokerCounts = this.ctx.brokers.countByNode();
		return this.ctx.db
			.select()
			.from(nodes)
			.all()
			.map((node) => {
				const stats = parseJson<Record<string, unknown> | null>(node.statsJson, null);
				const total = stats?.diskTotalBytes;
				return {
					nodeId: node.id,
					name: node.name,
					mode: node.mode,
					status: node.status,
					sliceMemoryMb: node.sliceMemoryMb,
					reservedMemoryMb: reserved.get(node.id) ?? 0,
					freeMemoryMb: node.sliceMemoryMb - (reserved.get(node.id) ?? 0),
					workloadCount:
						(workloadCounts.get(node.id) ?? 0) +
						(databaseCounts.get(node.id) ?? 0) +
						(storageCounts.get(node.id) ?? 0) +
						(brokerCounts.get(node.id) ?? 0),
					diskFreeBytes: nodeDiskFreeBytes(stats),
					diskTotalBytes:
						typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : null,
					reservedDiskBytes: reservedDisk.get(node.id) ?? 0,
					reservedCpuMillis: reservedCpu.get(node.id) ?? 0,
					cpuBudgetMillis: this.ctx.nodes.view(node).cpuBudgetMillis ?? null,
				};
			});
	}

	/**
	 * The read-only Capacity page (D473): each node's and the fleet's memory, disk and CPU, the
	 * largest holders, and recent placement refusals. Platform viewers only.
	 */
	capacityOverview(principal: Principal, options: { consumers?: number; perNode?: number; refusals?: number } = {}): CapacityOverviewView {
		const nodesView = this.capacity(principal);
		const all = capacityConsumers(this.ctx);
		const perNode = options.perNode ?? 5;
		const consumersByNode: Record<string, CapacityConsumerView[]> = {};
		for (const consumer of all) {
			const list = (consumersByNode[consumer.nodeId] ??= []);
			if (list.length < perNode) list.push(consumer);
		}
		return {
			nodes: nodesView,
			fleet: capacityFleet(nodesView),
			consumers: all.slice(0, options.consumers ?? 10),
			consumersByNode,
			refusals: this.placementRefusals.recent(options.refusals ?? 20).map((row) => ({
				at: new Date(row.at).toISOString(),
				kind: row.kind,
				name: row.name,
				memoryMb: row.memoryMb,
				message: row.message,
				rejections: row.rejections,
			})),
		};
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
		const identityNode = this.nodeHasCapability(nodeId, WORKLOAD_IDENTITY_CAPABILITY);
		return rows.flatMap(({ workload, project, deployment: current }) => {
			const currentSpec = this.specOf(project, workload);
			// A release command holds the new release back (H25, I16): until it succeeds every copy
			// keeps the deployment before, and a first deploy with no old copy renders nothing, so
			// the app cannot start ahead of its migrations.
			const awaitingRelease = this.awaitingRelease(workload, currentSpec);
			// Normally the rollout records the release the copies still run. If that pointer was
			// pruned, fall back to the deployment on the copies themselves, so a gated rollout never
			// blanks an app that has something running.
			const held = awaitingRelease ? this.copyRelease(workload.rolloutFromDeploymentId) ?? this.heldCopyRelease(workload) : null;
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
						this.attachmentsVersion(project.id, nodeId, spec.runtime, project.orgId, spec),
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
					const previous = row.deploymentId && row.deploymentId !== released.id ? this.copyRelease(row.deploymentId) : null;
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
	private heldCopyRelease(workload: WorkloadRow): ReturnType<WorkloadService['copyRelease']> {
		const rows = this.ctx.db
			.select({ deploymentId: workloadReplicas.deploymentId })
			.from(workloadReplicas)
			.where(and(eq(workloadReplicas.workloadId, workload.id), isNotNull(workloadReplicas.deploymentId)))
			.orderBy(workloadReplicas.replicaIndex)
			.all();
		for (const row of rows) {
			if (row.deploymentId === workload.deploymentId) continue;
			const release = this.copyRelease(row.deploymentId);
			if (release) return release;
		}
		return null;
	}

	/**
	 * Whether a release command still holds this workload's new deployment back (HA-PLAN H25,
	 * I16). Only a spec written while `RELEASE_PHASE` was on can carry `release`; with the flag off
	 * the leftover is inert, exactly as the capability gate treats it.
	 */
	private awaitingRelease(workload: WorkloadRow, spec: WorkloadSpec): boolean {
		if (!featureEnabled(this.ctx.config, 'RELEASE_PHASE') || !spec.release) return false;
		// Gate on the attempt, not on the mere presence of `release`: saving the command on a live
		// app creates no run, and `none` means there is nothing to wait for (H25).
		const state = this.ctx.releaseCommands.gate(workload.deploymentId).state;
		return state === 'pending' || state === 'failed';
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
			const spec = this.specOf(project as ProjectRow, workload);
			if (spec.runtime !== 'container' || !spec.image) continue;
			const image = desiredImage(spec);
			if (!image) continue;
			// `copyPlacements` synthesises the single-copy shape when there are no replica rows,
			// which is exactly the steady state of the apps that need a failover reserve.
			const copies = this.copyPlacements(workload);
			const here = copies.find((copy) => copy.nodeId === nodeId);
			const rolling = workload.rolloutStatus === 'rolling';
			if (here) {
				// Already on this image: nothing to pull.
				const hereDeployment = (here as { deploymentId?: string | null }).deploymentId ?? null;
				const running = hereDeployment && hereDeployment !== workload.deploymentId ? this.copyRelease(hereDeployment) : null;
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
			const candidate = this.copyCandidates(project as ProjectRow, spec, workload.id).find((node) => node.id === nodeId);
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
					ingress: this.specOf(project as ProjectRow, workload).ingress === 'none' ? 'none' : 'http',
					updatedAt: replica.updatedAt,
				});
			}
		}
		if (!featureEnabled(this.ctx.config, 'WORKLOAD_MOVES')) return copies;
		const computeNodes = this.candidates().filter((candidate) => candidate.roles?.includes('compute') ?? true);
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
			const singleSpec = this.specOf(project as ProjectRow, workload);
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
		spec: WorkloadSpec = this.specOf(project, workload),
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
			featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS') && (spec.runtime === 'process' || this.gatewayCrossNode(project, spec));
		if (crossNode) {
			if (this.gatewayCrossNode(project, spec) && spec.runtime === 'container') {
				if (this.ctx.storage.requiredNode(project.id)) return 'its private storage lives on that node';
				if (this.ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
				return null;
			}
			if (this.ctx.brokers.requiredNode(project.id)) return 'its message broker is only reachable on this node (D111)';
			return null;
		}
		try {
			if (this.attachmentNode(project.id)) return 'it runs next to its attached database, storage or broker (D56)';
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
		if (!this.nodeHasCapability(workload.nodeId, RUN_LEASES_CAPABILITY)) return null;
		// A worker that cannot move gains nothing from a lease and would only be stopped by it.
		if (this.moveBlocker(project, workload, spec)) return null;
		const computeNodes = this.ctx.db.select().from(nodes).all().filter((node) => this.ctx.nodes.view(node).roles.includes('compute'));
		return computeNodes.length >= 2 ? ttl : null;
	}

	/** True when the project consumes a database, private storage or a broker. */
	private hasAttachments(projectId: string): boolean {
		return (
			this.ctx.databases.requiredNode(projectId) !== null ||
			this.ctx.storage.requiredNode(projectId) !== null ||
			this.ctx.brokers.requiredNode(projectId) !== null
		);
	}

	/** Can this node run the workload at all (a functions host, a Node.js runtime)? */
	private canHost(nodeId: string, spec: WorkloadSpec, projectId?: string): boolean {
		return this.hostBlocker(nodeId, spec, projectId) === null;
	}

	/** Why this node cannot run the workload, or null when it can (`canHost`). */
	private hostBlocker(nodeId: string, spec: WorkloadSpec, projectId?: string, nodeName?: string): string | null {
		// A node where another app holds this one's port can never take it (D225).
		if (projectId) {
			const conflict = nodePortConflict(this.ctx, projectId, spec, nodeId, nodeName);
			if (conflict) return conflict;
		}
		// With the gateway on, a container needs the node's forwarder and CA: an agent that does not
		// declare the capability cannot host one, wherever the move was planned (H24, mixed versions).
		if (spec.runtime === 'container' && featureEnabled(this.ctx.config, 'ENDPOINTS_GATEWAY')) {
			if (!this.nodeHasCapability(nodeId, ENDPOINTS_GATEWAY_CAPABILITY)) return 'its agent has no endpoint gateway';
		}
		try {
			if (spec.runtime === 'function') this.assertFunctionTarget(nodeId, Boolean(spec.function && functionIsPython(spec.function)));
			if (spec.runtime === 'process' && spec.engine === 'node') this.assertNodeEngineTarget(nodeId);
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : 'it cannot run this runtime';
		}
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
		const project = this.requireProject(workload.projectId);
		const spec = this.specOf(project, workload);
		const siblings = this.ctx.db
			.select()
			.from(workloadReplicas)
			.where(eq(workloadReplicas.workloadId, row.workloadId))
			.all()
			.filter((other) => other.id !== row.id);
		const all = this.candidates({ excludeWorkloadId: workload.id });
		const zoneOf = new Map(all.map((candidate) => [candidate.id, candidate.zone ?? 'default']));
		const spread = this.effectiveSpread(resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread));
		const keptNodes = new Set(siblings.map((other) => other.nodeId));
		const keptZones = new Set(siblings.map((other) => zoneOf.get(other.nodeId) ?? 'default'));
		const regionOfNode = new Map(all.map((candidate) => [candidate.id, candidate.region ?? DEFAULT_REGION]));
		const keptRegions = new Set(siblings.map((other) => regionOfNode.get(other.nodeId) ?? DEFAULT_REGION));
		// The siblings still hold their own shares; only this copy's room was given back above.
		const share = Math.ceil(workload.memoryMb / Math.max(1, siblings.length + 1));
		for (const candidate of all) if (keptNodes.has(candidate.id)) candidate.reservedMemoryMb += share;
		const candidates = this.replicaCandidates(
			all
				.filter((candidate) => candidate.id !== row.nodeId && !exclude.has(candidate.id))
				.filter((candidate) => to === undefined || candidate.id === to)
				.filter((candidate) => !keptNodes.has(candidate.id))
				.filter((candidate) => spread !== 'zone' || !keptZones.has(candidate.zone ?? 'default'))
				.filter((candidate) => spread !== 'region' || !keptRegions.has(candidate.region ?? DEFAULT_REGION))
				.filter((candidate) => schedulingBlocker(candidate, placementSpecFor(project)?.tolerations) === null)
				.filter((candidate) => this.canHost(candidate.id, spec, workload.projectId)),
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
		const project = this.requireProject(workload.projectId);
		const spec = this.specOf(project, workload);
		const blocker = this.moveBlocker(project, workload, spec, options);
		if (blocker) return { ok: false, message: `placement_blocked: ${project.slug} cannot move because ${blocker}.` };
		const candidates = this.candidates({ excludeWorkloadId: workload.id }).filter(
			(candidate) =>
				candidate.id !== workload.nodeId && !exclude.has(candidate.id) && this.canHost(candidate.id, spec, workload.projectId),
		);
		if (candidates.length === 0)
			return { ok: false, message: 'placement_blocked: no other online node can take this workload.' };
		const placementSpec = placementSpecFor(project);
		const decision = resolvePlacement({
			runtime: effectiveRuntime(project),
			requested: to ?? 'auto',
			memoryMb: reservedMemoryMb(spec),
			cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
			edgeNodeId: this.edgeNodeId(),
			candidates,
			spec: placementSpec,
			nearNodeIds: placementSpec?.near ? this.nearNodeIds(placementSpec.near) : undefined,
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
		this.reconcileEndpoints(workload.projectId, [row.nodeId]);
		this.ctx.projects.bump(this.requireProject(workload.projectId).orgId);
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
		const project = this.requireProject(workload.projectId);
		const spec = this.specOf(project, workload);
		const now = this.ctx.now();
		const sourceOnline =
			this.ctx.db.select({ status: nodes.status }).from(nodes).where(eq(nodes.id, from)).get()?.status !== 'offline';
		const surge = reason !== 'failover' && sourceOnline && spec.ingress !== 'none' && !this.hasAttachments(project.id);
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
		this.reconcileEndpoints(projectId, [fromNodeId]);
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
		const candidates = this.candidates();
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
			const spec = this.specOf(project as ProjectRow, workload);
			const spread = this.effectiveSpread(resolvedSpread(spec.placement, placementSpecFor(project as ProjectRow), this.ctx.cluster.get().replicas.spread));
			const allowed = candidates.filter((candidate) => this.canHost(candidate.id, spec, workload.projectId)).map((candidate) => candidate.id);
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
		const project = this.requireProject(row.projectId);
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
		const previous = copy?.deploymentId && copy.deploymentId !== row.deploymentId ? this.copyRelease(copy.deploymentId) : null;
		const spec = previous?.spec ?? this.specOf(project, row);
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
		const release = this.copyRelease(releaseId);
		if (!release || release.deployment.projectId !== row.projectId) throw new NotFoundError('Release');
		const project = this.requireProject(row.projectId);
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
			activationVersion: activationVersion(spec, this.attachmentsVersion(row.projectId, nodeId, spec.runtime, row.orgId, spec)),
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
		const project = this.requireProject(row.projectId);
		const spec = this.specOf(project, row);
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
		if (!workloadGetsIdentity(spec) || !this.nodeHasCapability(nodeId, WORKLOAD_IDENTITY_CAPABILITY))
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
			{ sts: this.nodeHasCapability(nodeId, STORAGE_STS_CAPABILITY) },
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
		const project = this.requireProject(row.projectId);
		const spec = this.specOf(project, row);
		if (replica >= spec.replicas) throw new NotFoundError('Workload replica');
		if (!workloadGetsIdentity(spec) || !this.nodeHasCapability(nodeId, WORKLOAD_IDENTITY_CAPABILITY))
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

	/** Does this node's agent advertise a capability? An agent that predates capabilities has none. */
	private nodeHasCapability(nodeId: string, capability: string): boolean {
		const row = this.ctx.db
			.select({ capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.where(eq(nodes.id, nodeId))
			.get();
		return nodeCapabilities(row?.capabilitiesJson ?? null).includes(capability);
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
		if (project && from && !workload.rolloutAuto && this.ctx.cluster.get().scheduling.autoRollback && this.copyRelease(from)) {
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
			const spec = project ? this.specOf(project, workload) : null;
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
				if (project && from && !workload.rolloutAuto && this.ctx.cluster.get().scheduling.autoRollback && this.copyRelease(from)) {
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
		const current = workload ? this.specOf(project, workload) : (this.projectSpec(project) ?? this.defaultSpec(project));
		const from = current.replicas;
		const limit = this.ctx.cluster.get().replicas.max;
		if (replicas > limit) throw new ValidationError(`This install allows at most ${limit} replicas per workload.`);
		const check = (count: number): WorkloadSpec => {
			const parsed = workloadSpecSchema.safeParse({ ...current, replicas: count });
			if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'That number of copies is not valid for this app.', parsed.error.issues);
			return parsed.data;
		};
		let next = check(replicas);
		const { mode, blocker } = this.scalingMode(project, next, workload);
		if (replicas > 1 && mode === 'single') throw new ValidationError(`"${project.slug}" cannot run ${replicas} copies: ${blocker}.`);

		if (workload?.rolloutSurge)
			throw new ConflictError(`"${project.slug}" is in the middle of a deploy. Scale it once the new release is up.`);
		const now = this.ctx.now();
		let added: ReplicaRow[] = [];
		let removed: ReplicaRow[] = [];
		const nodesBefore = new Set(workload ? this.copyPlacements(workload).map((copy) => copy.nodeId) : []);
		if (workload) {
			const prior = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
			if (mode === 'spread' || mode === 'stack') {
				const plan = (count: number) =>
					planReplicas({
						regions: featureEnabled(this.ctx.config, 'REGIONS'),
						count,
						memoryMb: next.memoryMb,
						cpuMillis: Math.round((next.cpus ?? 1) * 1000),
						spread: this.effectiveSpread(resolvedSpread(next.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
						strategy: this.ctx.cluster.get().scheduling.strategy,
						stack: mode === 'stack',
						reason: 'scale',
						existing: this.copyPlacements(workload),
						...this.copyCandidateSet(project, next, workload.id),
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
							? this.copyPlacements(workload).map((copy) => ({ id: newId('wrl_'), workloadId: workload.id, projectId: project.id, nodeId: copy.nodeId, replicaIndex: copy.index, status: workload.status, placementReason: 'deploy', deploymentId: null, appliedVersion: null, rolledAt: null, createdAt: now, updatedAt: now }))
							: [];
					for (const row of seed) this.ctx.db.insert(workloadReplicas).values(row).run();
					const written = this.writeCopies(workload.id, project.id, [...prior, ...seed], assignments, now);
					added = written.added;
					removed = written.removed;
					const first = assignments[0]!;
					if (first.nodeId !== workload.nodeId)
						this.ctx.db.update(workloads).set({ nodeId: first.nodeId }).where(eq(workloads.id, workload.id)).run();
				}
			} else if (replicas > from) {
				// Every copy shares the app's node, so that node must hold the extra reservation.
				const node = this.candidates({ excludeWorkloadId: workload.id }).find((candidate) => candidate.id === workload.nodeId);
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
		const configured = this.projectSpec(project);
		if (configured) {
			const saved = workloadSpecSchema.safeParse({ ...configured, replicas: next.replicas });
			if (saved.success)
				this.ctx.db.update(projects).set({ workloadJson: JSON.stringify(saved.data), updatedAt: now }).where(eq(projects.id, project.id)).run();
		}
		if (workload) this.reconcileEndpoints(project.id, nodesBefore);
		this.ctx.projects.bump(project.orgId);
		const brief = (row: ReplicaRow) => ({ index: row.replicaIndex, nodeId: row.nodeId });
		return { from, to: next.replicas, added: added.map(brief), removed: removed.map(brief) };
	}

	/** How many copies this fleet could run right now, counting the ones that already do. */
	scaleCapacity(project: ProjectRow, workload: WorkloadRow | null, spec: WorkloadSpec): number {
		const limit = this.ctx.cluster.get().replicas.max;
		const { mode } = this.scalingMode(project, { ...spec, replicas: 2 }, workload);
		if (mode === 'single') return 1;
		if (mode === 'node') {
			const node = this.candidates({ excludeWorkloadId: workload?.id }).find((candidate) => candidate.id === workload?.nodeId);
			if (!node || spec.memoryMb <= 0) return limit;
			return Math.max(1, Math.min(limit, Math.floor((node.sliceMemoryMb - node.reservedMemoryMb) / spec.memoryMb)));
		}
		const planned = planReplicas({
			regions: featureEnabled(this.ctx.config, 'REGIONS'),
			count: limit,
			memoryMb: spec.memoryMb,
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			spread: this.effectiveSpread(resolvedSpread(spec.placement, placementSpecFor(project), this.ctx.cluster.get().replicas.spread)),
			stack: mode === 'stack',
			existing: workload ? this.copyPlacements(workload) : [],
			candidates: this.copyCandidates(project, spec, workload?.id),
		});
		return Math.max(1, planned.ok ? limit : planned.placeable);
	}

	/** The runner pool as GitHub reports it, for the dashboard and `GET .../runners`. */
	async runnerPool(principal: Principal, project: ProjectRow): Promise<GithubRunnerPoolView | null> {
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
		const spec = row ? this.specOf(project, row) : this.projectSpec(project);
		if (!spec?.runner) return null;
		return this.ctx.githubRunners.pool(principal, project, spec);
	}

	private requireProject(projectId: string): ProjectRow {
		const row = this.ctx.db.select().from(projects).where(eq(projects.id, projectId)).get();
		if (!row) throw new NotFoundError('Project');
		return row as ProjectRow;
	}

	private toView(project: ProjectRow, row: WorkloadRow): WorkloadView {
		const spec = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null)).data;
		return {
			ingress: spec?.ingress ?? 'http',
			replicas: spec?.replicas ?? 1,
			runner: spec?.runner ? { provider: 'github', target: githubRunnerTarget(spec.runner) } : null,
			id: row.id,
			projectId: project.id,
			projectSlug: project.slug,
			deploymentId: row.deploymentId,
			nodeId: row.nodeId,
			runtime: workloadRuntimeOf(row),
			status: row.status,
			memoryMb: row.memoryMb,
			cpus: row.cpus,
			// A function's socket follows the workload id (phase 4). Recomputed from the row id so a
			// row written before this change still reports the socket the helper now creates.
			upstream: (spec?.runtime === 'function' ? upstreamFor(row.id, spec) : null) ?? row.upstream,
			// Containers (R1): the image as configured and the digest the running deployment pinned.
			image: spec?.image ?? null,
			imageDigest: spec?.imageDigest ?? null,
			message: row.message,
			createdAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
		};
	}

	/**
	 * The node a project must run on because of its attached databases, private storage and
	 * brokers, or null when nothing pins it. Throws when they live on different nodes.
	 */
	attachmentNode(projectId: string): string | null {
		const nodeIds = [
			...new Set(
				[
					this.ctx.databases.requiredNode(projectId),
					this.ctx.storage.requiredNode(projectId),
					this.ctx.brokers.requiredNode(projectId),
					this.ctx.ai.requiredNode(projectId),
				].filter((id): id is string => id !== null),
			),
		];
		if (nodeIds.length > 1)
			throw new ValidationError(
				'Attached databases, private storage and brokers live on different nodes; detach one, or make the storage public.',
			);
		return nodeIds[0] ?? null;
	}

	/**
	 * Attachment fingerprint for the activation version. Databases alone keep their existing
	 * fingerprint, and projects with no attachments keep the plain spec hash (no restart on upgrade).
	 * Secret references add the version each one resolves to, so saving a new secret value restarts
	 * the app with it; a spec without secret references keeps its hash.
	 */
	private attachmentsVersion(
		projectId: string,
		nodeId: string | null,
		runtime: WorkloadRuntime,
		orgId: string,
		spec: WorkloadSpec,
	): string {
		return [
			this.ctx.databases.consumerVersion(projectId, nodeId, runtime),
			this.ctx.storage.consumerVersion(projectId, nodeId, runtime),
			this.ctx.brokers.consumerVersion(projectId, nodeId, runtime),
			this.ctx.ai.consumerVersion(projectId, nodeId, runtime),
			this.ctx.userPools.consumerVersion(projectId),
			this.ctx.email.consumerVersion(projectId),
			this.ctx.appVolumes.projectVersion(projectId),
			this.secretsVersion(orgId, projectId, spec),
			this.restartVersion(projectId),
		]
			.filter(Boolean)
			.join(':');
	}

	/** A console restart (D127) bumps this; zero adds nothing, so existing hashes stay put. */
	private restartVersion(projectId: string): string {
		const generation =
			this.ctx.db
				.select({ generation: workloads.restartGeneration })
				.from(workloads)
				.where(eq(workloads.projectId, projectId))
				.get()?.generation ?? 0;
		return generation > 0 ? `restart:${generation}` : '';
	}

	private secretsVersion(orgId: string, projectId: string, spec: WorkloadSpec): string {
		if (spec.secrets.length === 0) return '';
		const resolved = spec.secrets.map((ref) => {
			const found = this.ctx.secrets.resolve(orgId, projectId, ref.name);
			const version = ref.version ?? found?.versions[0] ?? 0;
			return `${ref.name}=${found?.scope ?? 'missing'}@${version}`;
		});
		return `secrets:${sha256Hex(resolved.join(','))}`;
	}

	/** Resolve a `near` reference to the node running that database or storage instance. */
	private nearNodeIds(reference: string): string[] {
		const database = this.ctx.sqlite
			.query<{ nodeId: string }, [string, string]>(
				'SELECT node_id AS nodeId FROM databases WHERE (id = ? OR name = ?) AND deleted_at IS NULL LIMIT 1',
			)
			.get(reference, reference);
		if (database) return [database.nodeId];
		const storage = this.ctx.sqlite
			.query<{ nodeId: string }, [string, string]>(
				'SELECT node_id AS nodeId FROM storage_instances WHERE (id = ? OR name = ?) AND deleted_at IS NULL LIMIT 1',
			)
			.get(reference, reference);
		return storage ? [storage.nodeId] : [];
	}

	/** Edge node id (config or first edge), for placement by other services. */
	edgeNode(): string | null {
		return this.edgeNodeId();
	}

	/** Placement candidates with current reservations (workloads + databases). */
	placementCandidates(): PlacementCandidate[] {
		return this.candidates();
	}

	private edgeNodeId(): string | null {
		if (this.ctx.config.edgeNodeId) return this.ctx.config.edgeNodeId;
		return (
			this.ctx.sqlite
				.query<{ id: string }, []>("SELECT id FROM nodes WHERE mode = 'edge' ORDER BY created_at ASC LIMIT 1")
				.get()?.id ?? null
		);
	}

	/**
	 * The spread placement applies (HA-PLAN H26): a stored `spread: region` is placed as `zone` while
	 * `REGIONS` is off (`placementSpread`), and across regions while it is on.
	 */
	private effectiveSpread(spread: ReplicaSpread): ReplicaSpread {
		return placementSpread(spread, { REGIONS: featureEnabled(this.ctx.config, 'REGIONS') });
	}

	/** Candidates as the spread planner wants them: compute nodes, ingress nodes last. */
	private replicaCandidates(candidates: PlacementCandidate[]) {
		return candidates
			.filter((candidate) => candidate.roles?.includes('compute') ?? candidate.mode !== 'edge')
			.map((candidate) => ({
				id: candidate.id,
				name: candidate.name,
				zone: candidate.zone ?? 'default',
				region: candidate.region ?? DEFAULT_REGION,
				status: candidate.status,
				freeMemoryMb: candidate.sliceMemoryMb - candidate.reservedMemoryMb,
				freeCpuMillis:
					candidate.cpuBudgetMillis == null ? null : candidate.cpuBudgetMillis - (candidate.reservedCpuMillis ?? 0),
				ingress: candidate.mode === 'edge' || (candidate.roles?.includes('ingress') ?? false),
				pressured: candidate.pressured,
			}));
	}

	/**
	 * What a workload itself reserves, per node, so a redeploy or a move is not refused for the
	 * room its own running copies already hold.
	 */
	private ownReservation(workloadId: string): Map<string, { memoryMb: number; cpuMillis: number }> {
		const own = new Map<string, { memoryMb: number; cpuMillis: number }>();
		const row = this.ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
		if (!row || !ACTIVE_STATUSES.includes(row.status)) return own;
		const copies = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workloadId)).all();
		const add = (nodeId: string, memoryMb: number) => {
			const entry = own.get(nodeId) ?? { memoryMb: 0, cpuMillis: 0 };
			own.set(nodeId, { memoryMb: entry.memoryMb + memoryMb, cpuMillis: entry.cpuMillis + row.cpus * 1000 });
		};
		if (copies.length > 0) for (const copy of copies) add(copy.nodeId, Math.ceil(row.memoryMb / copies.length));
		else if (row.nodeId) add(row.nodeId, row.memoryMb);
		return own;
	}

	/** Mark the nodes where another app already holds this app's loopback port (D225). */
	private withPortConflicts(candidates: PlacementCandidate[], projectId: string, spec: WorkloadSpec): PlacementCandidate[] {
		return candidates.map((candidate) => ({
			...candidate,
			portConflict: nodePortConflict(this.ctx, projectId, spec, candidate.id, candidate.name),
		}));
	}

	private nodeName(nodeId: string): string {
		return this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? nodeId;
	}

	private candidates(options: { excludeWorkloadId?: string } = {}): PlacementCandidate[] {
		const reserved = this.reservedByNode();
		const reservedDisk = this.ctx.appVolumes.reservedDiskByNode();
		const reservedCpu = this.reservedCpuByNode();
		if (options.excludeWorkloadId)
			for (const [nodeId, own] of this.ownReservation(options.excludeWorkloadId)) {
				reserved.set(nodeId, Math.max(0, (reserved.get(nodeId) ?? 0) - own.memoryMb));
				reservedCpu.set(nodeId, Math.max(0, (reservedCpu.get(nodeId) ?? 0) - own.cpuMillis));
			}
		// Overcommit raises the admission ceiling, never the slice's own limit on the node (D214).
		const { memoryOvercommitPercent, cpuOvercommitPercent, memoryPressurePercent } = this.ctx.cluster.get().scheduling;
		// Disk tiers (plus `remote`) answer the `volumeClass` / `volumeId` placement constraints (D169).
		const volumeFacts = this.ctx.disks.placementFacts();
		const nodeRows = this.ctx.db.select().from(nodes).all();
		const viewsById = new Map(this.ctx.nodes.views(nodeRows).map((view) => [view.id, view]));
		return nodeRows.map((node) => {
				const facts = viewsById.get(node.id)!;
				const volume = volumeFacts.get(node.id);
				return {
					id: node.id,
					name: node.name,
					mode: node.mode,
					status: node.status,
					sliceMemoryMb: Math.floor((node.sliceMemoryMb * memoryOvercommitPercent) / 100),
					reservedMemoryMb: reserved.get(node.id) ?? 0,
					diskFreeBytes: nodeDiskFreeBytes(parseJson<Record<string, unknown> | null>(node.statsJson, null)),
					reservedDiskBytes: reservedDisk.get(node.id) ?? 0,
					zone: facts.zone,
					region: facts.region,
					roles: facts.roles,
					labels: facts.derivedLabels,
					taints: facts.taints,
					maintenance: facts.maintenance?.reason ?? null,
					volumeClasses: volume?.classes ?? [],
					volumeIds: volume?.ids ?? [],
					cpuBudgetMillis:
						facts.cpuBudgetMillis == null ? facts.cpuBudgetMillis : Math.floor((facts.cpuBudgetMillis * cpuOvercommitPercent) / 100),
					reservedCpuMillis: reservedCpu.get(node.id) ?? 0,
					pressured: hostMemoryPercent(node.statsJson) >= memoryPressurePercent,
				};
			});
	}

	/** CPU already reserved by workloads, databases and storage instances, in millis. */
	private reservedCpuByNode(): Map<string, number> {
		const reserved = new Map<string, number>();
		const add = (rows: Array<{ nodeId: string | null; total: number | null }>) => {
			for (const row of rows)
				if (row.nodeId) reserved.set(row.nodeId, (reserved.get(row.nodeId) ?? 0) + Math.round(row.total ?? 0));
		};
		add(
			this.ctx.sqlite
				.query<{ nodeId: string | null; total: number | null }, [string, string, string]>(
					`SELECT w.node_id AS nodeId, SUM(w.cpus * 1000) AS total FROM workloads w
					 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
					 WHERE w.node_id IS NOT NULL AND w.status IN (?, ?, ?)
					   AND NOT EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id)
					 GROUP BY w.node_id`,
				)
				.all('pending', 'starting', 'running'),
		);
		// A spread workload (C4) reserves one share on each copy's own node, not all on copy 0's.
		add(
			this.ctx.sqlite
				.query<{ nodeId: string | null; total: number | null }, [string, string, string]>(
					 `SELECT r.node_id AS nodeId, SUM(w.cpus * 1000) AS total FROM workload_replicas r
					  JOIN workloads w ON w.id = r.workload_id
					  JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
					  WHERE w.status IN (?, ?, ?) GROUP BY r.node_id`,
				)
				.all('pending', 'starting', 'running'),
		);
		add(
			this.ctx.sqlite
				.query<{ nodeId: string | null; total: number | null }, []>(
					'SELECT node_id AS nodeId, SUM(cpus * 1000) AS total FROM databases WHERE deleted_at IS NULL GROUP BY node_id',
				)
				.all(),
		);
		add(
			this.ctx.sqlite
				.query<{ nodeId: string | null; total: number | null }, []>(
					'SELECT node_id AS nodeId, SUM(cpus * 1000) AS total FROM storage_instances WHERE deleted_at IS NULL GROUP BY node_id',
				)
				.all(),
		);
		return reserved;
	}

	private reservedByNode(): Map<string, number> {
		const rows = this.ctx.sqlite
			.query<{ nodeId: string; total: number | null }, [string, string, string]>(
				// Only live projects reserve budget: a trashed project's workload is no longer in desired
				// state, so its agent stops it and never reports it again (docs/OPERATIONS.md L5).
				`SELECT w.node_id AS nodeId, SUM(w.memory_mb) AS total FROM workloads w
				 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
				 WHERE w.node_id IS NOT NULL AND w.status IN (?, ?, ?)
				   AND NOT EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id)
				 GROUP BY w.node_id`,
			)
			.all('pending', 'starting', 'running');
		const reserved = new Map(rows.map((row) => [row.nodeId, row.total ?? 0]));
		// A spread workload (C4) holds `memory_mb` for the whole set; each copy's share is charged
		// to the node that runs it. Charging the total to copy 0's node starved that node and left
		// the others looking empty.
		const spread = this.ctx.sqlite
			.query<{ nodeId: string; total: number | null }, [string, string, string]>(
				`SELECT r.node_id AS nodeId,
				        SUM(w.memory_mb * 1.0 / (SELECT COUNT(*) FROM workload_replicas c WHERE c.workload_id = w.id)) AS total
				 FROM workload_replicas r
				 JOIN workloads w ON w.id = r.workload_id
				 JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
				 WHERE w.status IN (?, ?, ?) GROUP BY r.node_id`,
			)
			.all('pending', 'starting', 'running');
		for (const row of spread) reserved.set(row.nodeId, (reserved.get(row.nodeId) ?? 0) + Math.ceil(row.total ?? 0));
		// Managed databases and storage share the same slice budget (D55, S1).
		for (const [nodeId, total] of this.ctx.databases.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		for (const [nodeId, total] of this.ctx.storage.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		for (const [nodeId, total] of this.ctx.brokers.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		for (const [nodeId, total] of this.ctx.ai.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		for (const [nodeId, total] of this.ctx.kubernetes.reservedByNode())
			reserved.set(nodeId, (reserved.get(nodeId) ?? 0) + total);
		return reserved;
	}

	private countByNode(): Map<string, number> {
		const rows = this.ctx.sqlite
			.query<{ nodeId: string; n: number }, []>(
				'SELECT node_id AS nodeId, COUNT(*) AS n FROM workloads WHERE node_id IS NOT NULL GROUP BY node_id',
			)
			.all();
		return new Map(rows.map((row) => [row.nodeId, row.n]));
	}
}

const RUNNER_MESSAGE_PREFIX = 'Runner: ';

/** Slice budget a workload reserves: one share per replica (D90). */
export function reservedMemoryMb(spec: Pick<WorkloadSpec, 'memoryMb' | 'replicas'>): number {
	return spec.memoryMb * (spec.replicas ?? 1);
}

const STATUS_RANK: Record<WorkloadStatus, number> = { failed: 4, pending: 3, starting: 2, stopped: 1, running: 0 };

/**
 * Fold replica reports (`<id>-r<n>`) into one report per workload: the worst status wins and
 * restarts is the largest count, so one crash-looping copy marks the pool failed.
 */
export function aggregateReplicaReports(
	reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
): Array<{ id: string; status: WorkloadStatus; restarts: number }> {
	const merged = new Map<string, { id: string; status: WorkloadStatus; restarts: number }>();
	for (const report of reports) {
		const { workloadId } = parseWorkloadReplicaId(report.id);
		const current = merged.get(workloadId);
		if (!current) {
			merged.set(workloadId, { id: workloadId, status: report.status, restarts: report.restarts });
			continue;
		}
		if (STATUS_RANK[report.status] > STATUS_RANK[current.status]) current.status = report.status;
		current.restarts = Math.max(current.restarts, report.restarts);
	}
	return [...merged.values()];
}

/**
 * The upstream Caddy proxies to on the workload's node. Socket activation is the default.
 *
 * `id` is the socket id: a function passes its desired-state id — the workload id for replica 0
 * and `<id>-r<n>` for the rest (phase 4, `workloadReplicaId`) — so every host has its own socket.
 * Processes and containers pass the project id, which is the socket the helper has always created.
 */
export function upstreamFor(id: string, spec: WorkloadSpec): string {
	// Workers have no route; the value is never dialled and marks the row in listings.
	if (spec.ingress === 'none') return 'none';
	// A compose stack's primary route is the project's own host; other routes carry their own
	// loopback port in the desired-state route list.
	if (spec.runtime === 'compose') {
		const route = spec.compose ? primaryComposeRoute(spec.compose) : null;
		return `127.0.0.1:${route?.hostPort ?? spec.port}`;
	}
	// Functions are socket-activated like a process app (D110): workerd takes the listener.
	if ((spec.runtime === 'process' || spec.runtime === 'function') && spec.socketActivation)
		return `unix//run/yoal-workloads/${id}.sock`;
	return `127.0.0.1:${spec.port}`;
}

/** The route the project's own host serves (the first one when the file marked none). */
/** The route the project's own host serves; null for a fully private stack. */
export function primaryComposeRoute(spec: Pick<ComposeSpec, 'routes'>): ComposeRoute | null {
	return spec.routes.find((route) => route.primary) ?? spec.routes[0] ?? null;
}

/** Whole-stack admission: every service reserves its own memory. */
export function composeMemoryMb(spec: Pick<ComposeSpec, 'services'>): number {
	return spec.services.reduce((total, service) => total + service.memoryMb, 0);
}

/** Whole-stack CPU reservation, rounded like a single workload's. */
export function composeCpus(spec: Pick<ComposeSpec, 'services'>): number {
	return spec.services.reduce((total, service) => total + service.cpus, 0);
}

/**
 * Stable hash of the parts that affect activation, so the agent knows when to re-fetch values.
 * `databases` is the attachment fingerprint; it is left out when empty so projects without
 * databases keep their existing version (no restart on upgrade).
 */
export function activationVersion(spec: WorkloadSpec, databases = ''): string {
	return sha256Hex(
		JSON.stringify({
			env: spec.env,
			secrets: spec.secrets,
			command: spec.command,
			image: spec.image,
			// Only pinned deployments carry it (R1), so every existing workload keeps its version.
			...(spec.imageDigest ? { imageDigest: spec.imageDigest } : {}),
			port: spec.port,
			...(databases ? { databases } : {}),
			// Only present when set, so existing workloads keep their version (no restart on upgrade).
			// `replicas` is left out on purpose: scaling adds or removes copies without restarting any.
			...(spec.ingress === 'none' ? { ingress: 'none' } : {}),
			...(spec.runner ? { runner: spec.runner } : {}),
			// A binding or compatibility change must restart the host, so the function spec is part of
			// the activation hash (D110). Omitted for every other tier, keeping existing versions.
			...(spec.function ? { function: spec.function } : {}),
			// An override changes the service account the token names, so it must re-apply. The token
			// itself is never hashed: a refresh must not restart the workload.
			...(spec.identity ? { identity: spec.identity } : {}),
			// Services, images, commands and routes are the compose program; any change re-renders.
			...(spec.compose ? { compose: spec.compose } : {}),
		}),
	);
}

/**
 * The image reference a node runs: `<registry>/<repository>@<digest>` once a deploy pinned it (R1),
 * else the image as configured (local images, runners, deployments from before pinning).
 */
export function desiredImage(spec: Pick<WorkloadSpec, 'image' | 'imageDigest'>): string | undefined {
	if (!spec.image) return undefined;
	return spec.imageDigest ? pinnedImageReference(spec.image, spec.imageDigest) : spec.image;
}

/** Capabilities a node reported in its last heartbeat; empty for agents that predate them. */
function nodeCapabilities(json: string | null): string[] {
	const parsed = parseJson<unknown>(json, []);
	return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
}

/** `storedRuntime` narrowed for a workload row, whose CHECK only allows process/container. */
function storedWorkloadRuntime(runtime: WorkloadRuntime): 'process' | 'container' {
	return storedRuntime(runtime) as 'process' | 'container';
}

function placementSpecFor(project: ProjectRow): import('@yoal/contracts').PlacementSpec | null {
	if (!project.placementJson) return null;
	try {
		const parsed = placementSpecSchema.safeParse(JSON.parse(project.placementJson));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * Clear the Bun default from a Node.js process app (D125), so the node runs its package.json
 * `start` script instead. A spec still carrying `bun run start` (the starting value of a new
 * process project, or one saved before the engine was switched) gets no command; any other
 * explicit command is the user's and is left alone.
 */
export function withEngineCommand(spec: WorkloadSpec): WorkloadSpec {
	if (spec.runtime !== 'process' || spec.engine !== 'node' || !spec.command) return spec;
	const bun = BUN_DEFAULT_COMMAND;
	const isBunDefault = spec.command.length === bun.length && spec.command.every((arg, index) => arg === bun[index]);
	if (!isBunDefault) return spec;
	const { command: _bun, ...rest } = spec;
	return rest as WorkloadSpec;
}

/** Host memory in use as a percentage, from the node's last heartbeat; 0 when it has not reported. */
function hostMemoryPercent(statsJson: string | null): number {
	const stats = parseJson<{ memoryBytes?: number; memoryTotalBytes?: number } | null>(statsJson, null);
	if (!stats?.memoryBytes || !stats.memoryTotalBytes) return 0;
	return (stats.memoryBytes / stats.memoryTotalBytes) * 100;
}
