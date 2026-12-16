/**
 * Deploy-time placement and recording: resolve a spec to a node (or a set of copies), then record
 * the workload and its copies for a deployment, including surge deploys.
 */
import { eq } from 'drizzle-orm';
import { deployments, workloadReplicas, workloads } from '@yoal/db';
import {
	resolvedSpread,
	ENDPOINTS_GATEWAY_CAPABILITY,
	functionIsPython,
	workloadSpecSchema,
	type ComposeSpec,
	type Principal,
	type WorkloadSpec,
	type WorkloadReplica,
	type EnvScope,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import { assertReleasePhaseSpec } from '../release-phase-gate.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, ValidationError } from '../errors.ts';
import { resolvePlacement } from '../placement.ts';
import { appSpecPortProblem, laterPortProblem, nodeAppPortClaims, nodePortConflict } from '../host-ports.ts';
import { planReplicas } from '../replicas.ts';
import { effectiveRuntime } from '../runtime-tier.ts';
import { parseJson, newId } from '../util.ts';
import type { ProjectRow } from '../projects.ts';
import type { PlacementRefusalLog } from '../placement-refusals.ts';
import type { WorkloadRow, ResolvedWorkload } from './types.ts';
import {
	reservedMemoryMb,
	upstreamFor,
	primaryComposeRoute,
	composeMemoryMb,
	composeCpus,
	activationVersion,
	withEngineCommand,
	storedWorkloadRuntime,
	placementSpecFor,
} from './pure.ts';
import { attachmentNode, gatewayCrossNode as canGatewayCrossNode, attachmentsVersion } from './attachments.ts';
import { copyCandidates, copyCandidateSet, scalingMode, effectiveSpread, withPortConflicts } from './candidates.ts';
import { candidates as nodeCandidates } from './capacity.ts';
import { writeCopies, copyPlacements, copyRelease, reconcileEndpoints, awaitingRelease } from './copies.ts';
import {
	nodeName,
	nodeHasCapability,
	edgeNodeId,
	nearNodeIds,
	assertFunctionTarget,
	assertNodeEngineTarget,
} from './nodes.ts';
import { projectSpec, defaultSpec, specOf, withEnvScope, assertRunnerResolvable } from './spec.ts';

/**
 * Loopback ports Yoal assigns to compose services (Caddy dials one per exposed service). The
 * range is deliberately above the managed-service ranges so a stack never steals a database,
 * broker or storage port. Ports are stable for a service until the stack changes.
 */
const COMPOSE_PORT_MIN = 30_000;
const COMPOSE_PORT_MAX = 39_999;

export function plan(
	ctx: CoreContext,
	refusals: PlacementRefusalLog,
	principal: Principal,
	project: ProjectRow,
	input?: Partial<WorkloadSpec>,
	/** D384: whose variable overrides the deployment gets; absent = the base (production). */
	options: { envScope?: EnvScope } = {},
): ResolvedWorkload {
	ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
	const runtime = effectiveRuntime(project);
	let spec = withEngineCommand(
		workloadSpecSchema.parse({
			...(projectSpec(ctx, project) ?? defaultSpec(ctx, project)),
			...input,
			runtime: runtime === 'static' ? (input?.runtime ?? 'process') : runtime,
		}),
	);
	if (options.envScope) spec = withEnvScope(ctx, project, spec, options.envScope);
	if (runtime === 'static')
		throw new ValidationError(
			`Project "${project.slug}" is static. Create it with runtime "process", "container", "function" or "compose" to run a workload.`,
		);
	if (runtime === 'function' && !featureEnabled(ctx.config, 'FUNCTIONS'))
		throw new ValidationError('Functions are not enabled on this platform (YOAL_FEATURE_FUNCTIONS).');
	if (input) assertReleasePhaseSpec(ctx.config, input, projectSpec(ctx, project));
	if (runtime === 'compose') {
		if (!featureEnabled(ctx.config, 'COMPOSE'))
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
	const reservedPort = appSpecPortProblem(ctx, spec) ?? laterPortProblem(ctx, project.id, spec);
	if (reservedPort) throw new ValidationError(reservedPort);
	if (ctx.relocations.isRelocating(project.id))
		throw new ConflictError(`"${project.slug}" is stopped while it moves to another node with its data. Deploy again once the move finishes.`);
	if (ctx.moves.quiescedProjectIds().has(project.id))
		throw new ConflictError(
			`"${project.slug}" is stopped while a database it uses moves to another node. Deploy again once the move finishes.`,
		);
	// A project with attached databases or private storage normally runs next to them (D56, S5).
	// With C2 endpoints enabled, a process app may run elsewhere: the consumer gets a loopback
	// endpoint and the provider listens on the overlay. H24 extends that to containers when
	// ENDPOINTS_GATEWAY is on and the node's agent advertises the capability; private storage and
	// brokers still pin, because they have no gateway endpoint yet.
	const processCrossNode = featureEnabled(ctx.config, 'SERVICE_ENDPOINTS') && runtime === 'process';
	let gatewayCrossNode = canGatewayCrossNode(ctx, project, spec);
	let crossNode = processCrossNode || gatewayCrossNode;
	let pinned = crossNode
		? gatewayCrossNode
			? (ctx.storage.requiredNode(project.id) ?? ctx.brokers.requiredNode(project.id))
			: ctx.brokers.requiredNode(project.id)
		: attachmentNode(ctx, project.id);
	// A node without the capability cannot run a container off its provider's node. Fall back to
	// today's same-node placement for that node instead of handing it fields it would ignore.
	if (gatewayCrossNode && pinned && !nodeHasCapability(ctx, pinned, ENDPOINTS_GATEWAY_CAPABILITY)) {
		gatewayCrossNode = false;
		crossNode = processCrossNode;
		pinned = attachmentNode(ctx, project.id);
	}
	if (pinned) {
		const conflict = crossNode
			? gatewayCrossNode
				? (ctx.storage.placementConflict(project, pinned) ?? ctx.brokers.placementConflict(project, pinned))
				: ctx.brokers.placementConflict(project, pinned)
			: (ctx.databases.placementConflict(project, pinned) ??
				ctx.storage.placementConflict(project, pinned) ??
				ctx.brokers.placementConflict(project, pinned));
		if (conflict) throw new ValidationError(conflict);
	}
	const placementSpec = placementSpecFor(project);
	const clusterConfig = ctx.cluster.get().replicas;
	const scheduling = ctx.cluster.get().scheduling;
	if (featureEnabled(ctx.config, 'MULTI_NODE_REPLICAS') && spec.replicas > clusterConfig.max)
		throw new ValidationError(`This install allows at most ${clusterConfig.max} replicas per workload.`);
	// A redeploy must not be refused for the room its own running copies already hold.
	const existing = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get() ?? null;
	const { mode, blocker } = scalingMode(ctx, project, spec, existing);
	if (spec.replicas > 1 && mode === 'single')
		throw new ValidationError(`"${project.slug}" cannot run ${spec.replicas} copies: ${blocker}.`);
	let replicas: WorkloadReplica[] | undefined;
	let decision: ReturnType<typeof resolvePlacement>;
	if (spec.replicas > 1 && (mode === 'spread' || mode === 'stack')) {
		// Copies that already run keep their node, so a deploy updates a set in place instead of
		// reshuffling it; only missing copies are placed (SCALING §3).
		const planned = planReplicas({
			regions: featureEnabled(ctx.config, 'REGIONS'),
			count: spec.replicas,
			memoryMb: spec.memoryMb,
			spread: effectiveSpread(ctx, resolvedSpread(spec.placement, placementSpec, clusterConfig.spread)),
			cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
			strategy: scheduling.strategy,
			stack: mode === 'stack',
			reason: 'deploy',
			existing: existing ? copyPlacements(ctx, existing) : [],
			...copyCandidateSet(ctx, project, spec, existing?.id),
		});
		if (!planned.ok) throw new ValidationError(planned.message, planned.refusals);
		replicas = planned.plan.assignments;
		decision = { ok: true, nodeId: replicas[0]!.nodeId, mode: 'worker', reason: 'Spread replica placement.' };
	} else {
		const baseCandidates = withPortConflicts(ctx, nodeCandidates(ctx, { excludeWorkloadId: existing?.id }), project.id, spec);
		let candidates = gatewayCrossNode && !pinned
			? baseCandidates.filter((candidate) => nodeHasCapability(ctx, candidate.id, ENDPOINTS_GATEWAY_CAPABILITY))
			: baseCandidates;
		// No node can take the container off its database's node: place it next to the database,
		// which is exactly today's behaviour and needs no gateway.
		if (gatewayCrossNode && !pinned && candidates.length === 0) {
			gatewayCrossNode = false;
			crossNode = processCrossNode;
			pinned = attachmentNode(ctx, project.id);
			candidates = baseCandidates;
		}
		const request = {
			runtime,
			memoryMb: reservedMemoryMb(spec),
			cpuMillis: (spec.cpus ?? 1) * 1000 * (spec.replicas ?? 1),
			edgeNodeId: edgeNodeId(ctx),
			candidates,
			spec: placementSpec,
			nearNodeIds: placementSpec?.near ? nearNodeIds(ctx, placementSpec.near) : undefined,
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
			refusals.record({
				at: ctx.now(),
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
		const conflict = nodePortConflict(ctx, project.id, spec, nodeId, nodeName(ctx, nodeId));
		if (conflict) throw new ConflictError(conflict);
	}
	if (featureEnabled(ctx.config, 'SERVICE_ENDPOINTS')) ctx.endpoints.reconcile(project.id, decision.nodeId);
	if (runtime === 'function') assertFunctionTarget(ctx, decision.nodeId, Boolean(spec.function && functionIsPython(spec.function)));
	if (featureEnabled(ctx.config, 'SERVICE_ENDPOINTS'))
		for (const replica of replicas ?? []) ctx.endpoints.reconcile(project.id, replica.nodeId);
	if (spec.runtime === 'process' && spec.engine === 'node')
		for (const nodeId of new Set([decision.nodeId, ...(replicas ?? []).map((replica) => replica.nodeId)]))
			assertNodeEngineTarget(ctx, nodeId);
	if (spec.compose) spec = { ...spec, compose: assignComposePorts(ctx, project, spec.compose, decision.nodeId) };
	if (spec.compose) {
		const primary = primaryComposeRoute(spec.compose);
		spec = { ...spec, port: primary?.hostPort ?? spec.port, healthPath: primary?.healthPath ?? spec.healthPath };
	}
	ctx.quota.assertCanAdmitMemory(
		project.orgId,
		project.id,
		Math.max(0, reservedMemoryMb(spec) - (existing?.memoryMb ?? 0)),
	);
	assertRunnerResolvable(ctx, project, spec);
	const upstream = upstreamFor(project.id, spec);
	return {
		spec,
		nodeId: decision.nodeId,
		upstream,
		activationVersion: activationVersion(spec, attachmentsVersion(ctx, project.id, decision.nodeId, spec.runtime, project.orgId, spec)),
		...(replicas ? { replicas } : {}),
	};
}

/**
 * Give every exposed compose service a stable loopback port on its node. Yoal assigns these
 * (never the compose file): a host port is host-global, so two stacks on one node must not
 * collide. An existing port is kept when it is still free, which keeps redeploys quiet.
 */
export function assignComposePorts(ctx: CoreContext, project: ProjectRow, spec: ComposeSpec, nodeId: string): ComposeSpec {
	// Every app port on the node counts, copies and process apps included (D225).
	const used = new Set<number>(nodeAppPortClaims(ctx, nodeId, project.id).keys());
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

/** Re-point the workload at an existing deployment (promote/rollback); placement is preserved. */
export function syncDeployment(ctx: CoreContext, project: ProjectRow, deploymentId: string, options: { auto?: boolean; holdCopies?: boolean } = {}): void {
	const deployment = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
	if (!deployment || !deployment.workloadJson || !deployment.nodeId) return;
	const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(deployment.workloadJson, null));
	if (!parsed.success) return;
	// A promote or rollback restores a release, not a scale: the number of copies is whatever
	// the app runs now, so rolling back never drops capacity that was added since (SCALING §2).
	const live = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	const liveSpec = live ? workloadSpecSchema.safeParse(parseJson<unknown>(live.specJson, null)).data : undefined;
	const scaled = liveSpec ? workloadSpecSchema.safeParse({ ...parsed.data, replicas: liveSpec.replicas }) : null;
	const spec = scaled?.success ? scaled.data : parsed.data;
	record(
		ctx,
		project,
		deploymentId,
		{
			spec,
			nodeId: deployment.nodeId,
			upstream: upstreamFor(project.id, spec),
			activationVersion: activationVersion(
				spec,
				attachmentsVersion(ctx, project.id, deployment.nodeId, spec.runtime, project.orgId, spec),
			),
		},
		{ keepSpread: true, auto: options.auto, holdCopies: options.holdCopies },
	);
}

/** Record the resolved workload for a new deployment (called from DeploymentService). */
export function record(
	ctx: CoreContext,
	project: ProjectRow,
	deploymentId: string,
	resolved: ResolvedWorkload,
	/** `auto` marks an automatic rollback: its own failure pauses instead of rolling back again. */
	options: { keepSpread?: boolean; auto?: boolean; holdCopies?: boolean } = {},
): void {
	const now = ctx.now();
	const existing = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	const id = existing?.id ?? newId('wld_');
	let priorRows = existing
		? ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).all()
		: [];
	const nodesBefore = new Set([...(existing?.nodeId ? [existing.nodeId] : []), ...priorRows.map((row) => row.nodeId)]);
	// The deployment the app actually runs. A surge deploy that is being replaced is undone first:
	// its temporary copy goes, and what counts is what the app's own copy is still on.
	let running = existing?.deploymentId ?? null;
	if (existing?.rolloutSurge) {
		const own = priorRows.find((row) => row.replicaIndex === 0);
		if (own?.deploymentId) running = own.deploymentId;
		ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).run();
		priorRows = [];
	}
	// A release still held behind its release command never ran (H25): the copies run what its
	// rollout came from, or nothing on a first deploy. A deploy on top must hold that, never
	// promote the held release to "what runs", whose migration may still be going or failed.
	if (existing && running === existing.deploymentId && awaitingRelease(ctx, existing, specOf(ctx, project, existing)))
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
	if (existing) ctx.db.update(workloads).set(values).where(eq(workloads.id, existing.id)).run();
	else
		ctx.db
			.insert(workloads)
			.values({ ...values, id, createdAt: now })
			.run();

	// Copies. A fresh plan names every copy (kept ones included); a plan with none means one
	// copy on the workload's node. A promote or rollback (`keepSpread`) leaves them alone.
	let kept = priorRows;
	if (resolved.replicas) kept = writeCopies(ctx, id, project.id, priorRows, resolved.replicas, now).kept;
	else if (!options.keepSpread) {
		ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).run();
		kept = [];
	}

	// A new release reaches a set of copies one at a time (SCALING §4): every copy that stays
	// where it is keeps running the previous deployment until the rollout controller reaches it.
	const scheduling = ctx.cluster.get().scheduling;
	const changed = running !== null && running !== deploymentId;
	const total = ctx.db.select({ id: workloadReplicas.id }).from(workloadReplicas).where(eq(workloadReplicas.workloadId, id)).all().length;
	// A release command gates the rollout (H25, I16): every copy stays on the old release until
	// it succeeds, whichever the scheduling settings say. No surge either: the temporary copy
	// would be the first thing to run the new release.
	const releaseSpec = featureEnabled(ctx.config, 'RELEASE_PHASE') ? resolved.spec.release : undefined;
	const gated = Boolean(releaseSpec) && changed && running !== null && kept.length > 0 && copyRelease(ctx, running) !== null;
	const rolling = !options.holdCopies && (gated || (changed && total >= 2 && kept.length > 0 && scheduling.rollingDeploys && copyRelease(ctx, running) !== null));
	let waiting = 0;
	// A release command that failed before any copy moved reverts the pointers only: its copies
	// are already where they belong, and re-writing them would be a rollout of its own.
	if (!options.holdCopies) {
		for (const row of kept) {
			// Mid-rollout, a copy not yet reached still runs the release before that one.
			const runs = row.deploymentId ?? running;
			const previous = rolling && runs && runs !== deploymentId && copyRelease(ctx, runs) !== null ? runs : null;
			if (previous) waiting += 1;
			ctx.db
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
		ctx.db
			.update(workloads)
			.set({ rolloutStatus: 'rolling', rolloutStartedAt: now, rolloutFromDeploymentId: running })
			.where(eq(workloads.id, id))
			.run();
	else if (!options.holdCopies && changed && total === 0 && existing && scheduling.rollingDeploys && scheduling.surgeDeploys && !releaseSpec)
		startSurge(ctx, project, { ...existing, ...values, id }, resolved.spec, running!, existing.status === 'running', now);
	// Moving off a release (deploy, promote or rollback) cancels its unstarted command, whether or
	// not the new release has one and whether or not the copies change: a rollback onto the
	// release a held one came from leaves `changed` false, and its migration must still never run
	// after the fact (I16/H25).
	if (existing && existing.deploymentId !== deploymentId && !options.holdCopies)
		ctx.releaseCommands.cancelSuperseded(id, deploymentId);
	// Queue the release command (idempotent: the I16 index is the lease). A superseded deploy's
	// unstarted attempt is cancelled so its migrations never run after the fact. A first deploy
	// has no previous release to hold, so its copies are withheld by desired state instead.
	if (releaseSpec && (changed || running === null) && !options.holdCopies) {
		ctx.releaseCommands.cancelSuperseded(id, deploymentId);
		ctx.releaseCommands.schedule({
			releaseId: deploymentId,
			orgId: project.orgId,
			projectId: project.id,
			workloadId: id,
			spec: releaseSpec,
			createdBy: null,
		});
	}
	// The project's own deploy decides whether it uses the endpoint gateway (HA-PLAN §9).
	if (featureEnabled(ctx.config, 'SERVICE_ENDPOINTS')) ctx.endpoints.recordGatewayMarker(project.id);
	reconcileEndpoints(ctx, project.id, nodesBefore);
}

/**
 * Deploy a single-copy HTTP app without a gap (SCALING §4): a temporary second copy starts on
 * another node on the new release, takes the traffic once it is healthy, and only then is the
 * app's own copy restarted. The extra copy is removed when the rollout ends. Skipped, leaving
 * the plain restart in place, when the app is not serving, must stay on its node, or no other
 * node has room.
 */
export function startSurge(ctx: CoreContext, project: ProjectRow, workload: WorkloadRow, spec: WorkloadSpec, running: string, serving: boolean, now: number): boolean {
	if (!serving || !workload.nodeId || spec.replicas !== 1 || spec.ingress === 'none') return false;
	if (scalingMode(ctx, project, { ...spec, replicas: 2 }, workload).mode !== 'spread') return false;
	if (copyRelease(ctx, running) === null) return false;
	const planned = planReplicas({
		regions: featureEnabled(ctx.config, 'REGIONS'),
		count: 2,
		memoryMb: spec.memoryMb,
		cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
		spread: effectiveSpread(ctx, resolvedSpread(spec.placement, placementSpecFor(project), ctx.cluster.get().replicas.spread)),
		strategy: ctx.cluster.get().scheduling.strategy,
		reason: 'surge',
		existing: [{ index: 0, nodeId: workload.nodeId }],
		candidates: copyCandidates(ctx, project, spec, workload.id),
	});
	if (!planned.ok || planned.kept.length !== 1) return false;
	const extra = planned.plan.assignments.find((copy) => copy.index !== 0)!;
	const row = { workloadId: workload.id, projectId: project.id, appliedVersion: null, rolledAt: null, createdAt: now, updatedAt: now };
	ctx.db
		.insert(workloadReplicas)
		.values([
			// The app's own copy: still serving, still on the release it was.
			{ ...row, id: newId('wrl_'), nodeId: workload.nodeId, replicaIndex: 0, status: 'running', placementReason: 'deploy', deploymentId: running },
			{ ...row, id: newId('wrl_'), nodeId: extra.nodeId, replicaIndex: extra.index, status: 'pending', placementReason: extra.reason, deploymentId: null },
		])
		.run();
	ctx.db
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
