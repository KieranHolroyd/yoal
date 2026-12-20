/**
 * Saving a project's workload configuration: the spec, its variables, a scope's env refresh, and
 * removing the workload.
 */
import { eq } from 'drizzle-orm';
import { projects, workloads } from '@yoal/db';
import {
	workloadSpecSchema,
	workloadVariablesSchema,
	type Principal,
	type WorkloadSpec,
	type WorkloadSpecInput,
	type WorkloadVariables,
	type WorkloadView,
	type EnvScope,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import { assertReleasePhaseSpec } from '../release-phase-gate.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { appSpecPortProblem, laterPortProblem, nodePortConflict } from '../host-ports.ts';
import { effectiveRuntime } from '../runtime-tier.ts';
import { parseJson } from '../util.ts';
import type { ProjectRow } from '../projects.ts';
import { reservedMemoryMb, upstreamFor, composeMemoryMb, composeCpus, storedWorkloadRuntime } from './pure.ts';
import { copyPlacements } from './copies.ts';
import { nodeName } from './nodes.ts';
import { scaleCopies } from './scaling.ts';
import {
	projectSpec,
	defaultSpec,
	specOf,
	withEnvScope,
	liveEnvScope,
	assertEnvResolvable,
	assertRunnerResolvable,
	view,
	requireProject,
} from './spec.ts';

/**
 * Persist the project-level spec (validated); placement is still resolved at deploy time. A saved
 * spec normally re-applies to the running workload at once. A deploy passes `live: false`: it
 * records the workload itself when the deployment lands, so a deploy that fails or is superseded
 * never changes what runs.
 */
export function setSpec(
	ctx: CoreContext,
	principal: Principal,
	project: ProjectRow,
	input: WorkloadSpecInput,
	options: { live?: boolean } = {},
): WorkloadView | null {
	ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
	const runtime = effectiveRuntime(project);
	if (runtime === 'static')
		throw new ValidationError(
			`Project "${project.slug}" is static. Create it with runtime "process", "container", "function" or "compose" to run a workload.`,
		);
	if (runtime === 'compose' && !featureEnabled(ctx.config, 'COMPOSE'))
		throw new ValidationError('Compose stacks are not enabled on this platform (YOAL_FEATURE_COMPOSE).');
	// The digest is Yoal's to set at deploy time (R1); an input never carries one.
	const { imageDigest: _ignored, ...specInput } = input as WorkloadSpecInput & { imageDigest?: string };
	assertReleasePhaseSpec(ctx.config, specInput as Partial<WorkloadSpec>, projectSpec(ctx, project));
	let spec = withoutComposeDigests(workloadSpecSchema.parse({ ...specInput, runtime }));
	if (spec.compose)
		spec = {
			...spec,
			memoryMb: composeMemoryMb(spec.compose),
			cpus: composeCpus(spec.compose),
			socketActivation: false,
		};
	assertEnvResolvable(ctx, project, spec);
	assertRunnerResolvable(ctx, project, spec);
	const reservedPort = appSpecPortProblem(ctx, spec) ?? laterPortProblem(ctx, project.id, spec);
	if (reservedPort) throw new ValidationError(reservedPort);
	const existing = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	// A port change applies on the app's current node(s) at once (the row below is re-applied),
	// so it must be free there now, not only at the next deploy (D225).
	if (existing) {
		const here = new Set([existing.nodeId, ...copyPlacements(ctx, existing).map((copy) => copy.nodeId)]);
		for (const nodeId of here) {
			if (!nodeId) continue;
			const conflict = nodePortConflict(ctx, project.id, spec, nodeId, nodeName(ctx, nodeId));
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
	const pinnedSpec: WorkloadSpec = withRunningComposeDigests(
		runningDigest?.imageDigest && runningDigest.image === spec.image
			? { ...spec, imageDigest: runningDigest.imageDigest }
			: spec,
		runningDigest,
	);
	// The running copy keeps the variable overrides of the environment it was deployed to (D384).
	const liveSpec = existing ? withEnvScope(ctx, project, pinnedSpec, liveEnvScope(ctx, existing)) : pinnedSpec;
	ctx.quota.assertCanAdmitMemory(
		project.orgId,
		project.id,
		Math.max(0, reservedMemoryMb(spec) - (existing?.memoryMb ?? 0)),
	);
	ctx.db
		.update(projects)
		.set({ workloadJson: JSON.stringify(spec), updatedAt: ctx.now() })
		.where(eq(projects.id, project.id))
		.run();
	if (options.live === false) {
		ctx.projects.bump(project.orgId);
		return view(ctx, requireProject(ctx, project.id));
	}
	if (existing)
		ctx.db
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
				updatedAt: ctx.now(),
			})
			.where(eq(workloads.id, existing.id))
			.run();
	ctx.projects.bump(project.orgId);
	if (existing && wantedReplicas !== spec.replicas) scaleCopies(ctx, requireProject(ctx, project.id), wantedReplicas);
	return view(ctx, project);
}

/** A compose service's digest is Yoal's to set at deploy time; a saved spec never carries one. */
function withoutComposeDigests(spec: WorkloadSpec): WorkloadSpec {
	if (!spec.compose?.services.some((service) => service.imageDigest)) return spec;
	return {
		...spec,
		compose: { ...spec.compose, services: spec.compose.services.map(({ imageDigest: _digest, ...service }) => service) },
	};
}

/**
 * Saving the spec of a running stack keeps each service's pinned digest while its image is
 * unchanged, exactly like a container's (R1): editing a variable neither restarts a service onto a
 * moved tag nor drops the pin. A service whose image changed runs by tag until the next deploy.
 */
function withRunningComposeDigests(spec: WorkloadSpec, running: WorkloadSpec | undefined): WorkloadSpec {
	if (!spec.compose || !running?.compose) return spec;
	const pinned = new Map(running.compose.services.map((service) => [service.name, service]));
	let changed = false;
	const services = spec.compose.services.map((service) => {
		const live = pinned.get(service.name);
		if (!live?.imageDigest || live.image !== service.image) return service;
		changed = true;
		return { ...service, imageDigest: live.imageDigest };
	});
	return changed ? { ...spec, compose: { ...spec.compose, services } } : spec;
}

/**
 * Replace a project's environment in one step: write any new secret values as project secrets,
 * then save the plain env and references into the spec. Everything is validated before the
 * first write, so a refused save creates no secret versions. A running workload restarts with
 * the result on its next reconcile.
 */
export async function setVariables(ctx: CoreContext, principal: Principal, project: ProjectRow, input: WorkloadVariables): Promise<WorkloadView | null> {
	ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
	const variables = workloadVariablesSchema.parse(input);
	// Adding a name needs `secret:create`, a new value for a live one `secret:update`; all are
	// checked before anything is written.
	for (const secret of variables.newSecrets) ctx.secrets.requireWrite(principal, { name: secret.name, projectId: project.id });
	const runtime = effectiveRuntime(project);
	if (runtime === 'static')
		throw new ValidationError(`Project "${project.slug}" is static and has no environment variables.`);
	const current = projectSpec(ctx, project);
	if (!current && runtime === 'container')
		throw new ValidationError('Set the container image under Runtime before adding variables.');
	const spec = workloadSpecSchema.parse({
		...(current ?? defaultSpec(ctx, project)),
		env: variables.env,
		secrets: variables.secrets,
	});
	const pending = new Set<string>();
	for (const secret of variables.newSecrets) {
		if (pending.has(secret.name)) throw new ValidationError(`Secret ${secret.name} is set more than once.`);
		pending.add(secret.name);
	}
	assertEnvResolvable(ctx, project, spec, pending);
	for (const secret of variables.newSecrets) {
		await ctx.secrets.set(principal, { name: secret.name, value: secret.value, projectId: project.id });
	}
	return setSpec(ctx, principal, project, spec);
}

/**
 * D384: after a scope's overrides change, a running app deployed to that scope restarts with the
 * new variables on its next reconcile, exactly as a save of the base variables does. Only env and
 * secret references are replaced; the rest of the live spec stays.
 */
export function refreshLiveEnv(ctx: CoreContext, project: ProjectRow, scope: EnvScope): boolean {
	const existing = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	if (!existing || liveEnvScope(ctx, existing) !== scope) return false;
	const base = projectSpec(ctx, project);
	if (!base) return false;
	const live = specOf(ctx, project, existing);
	const next = withEnvScope(ctx, project, { ...live, env: base.env, secrets: base.secrets }, scope);
	ctx.db
		.update(workloads)
		.set({ specJson: JSON.stringify(next), status: 'pending', updatedAt: ctx.now() })
		.where(eq(workloads.id, existing.id))
		.run();
	ctx.projects.bump(project.orgId);
	return true;
}

export function remove(ctx: CoreContext, principal: Principal, project: ProjectRow): void {
	ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
	const row = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	if (!row) throw new NotFoundError('Workload');
	const runner = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null)).data?.runner;
	ctx.db.delete(workloads).where(eq(workloads.id, row.id)).run();
	// Registrations are removed from GitHub in the background; the units stop on reconcile.
	void ctx.githubRunners.deregisterProject(project, runner);
	ctx.db.update(projects).set({ workloadJson: null, updatedAt: ctx.now() }).where(eq(projects.id, project.id)).run();
	ctx.audit.record({
		principal,
		action: 'workload.remove',
		resource: 'workload',
		resourceId: row.id,
		args: { project: project.slug },
		result: 'ok',
	});
	ctx.projects.bump(project.orgId);
}
