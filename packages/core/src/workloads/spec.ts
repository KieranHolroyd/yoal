/**
 * Reading and checking a workload spec: the configured and live spec, env scopes, and the checks a
 * spec must pass before it is saved or deployed.
 */
import { eq } from 'drizzle-orm';
import { deployments, projects, workloads } from '@yoal/db';
import {
	githubRunnerSecretNames,
	githubRunnerTarget,
	workloadEnvIssues,
	workloadSpecSchema,
	applyEnvOverrides,
	type GithubRunnerPoolView,
	type Principal,
	type WorkloadSpec,
	type WorkloadView,
	type EnvScope,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { NotFoundError, ValidationError } from '../errors.ts';
import { effectiveRuntime, workloadRuntimeOf } from '../runtime-tier.ts';
import { parseJson } from '../util.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow } from './types.ts';
import { upstreamFor } from './pure.ts';

/** Load the project's configured spec; `runtime` projects must have one. */
export function projectSpec(ctx: CoreContext, project: ProjectRow): WorkloadSpec | null {
	const raw = parseJson<unknown>(project.workloadJson, null);
	if (raw) return workloadSpecSchema.parse(raw);
	return null;
}

export function defaultSpec(ctx: CoreContext, project: ProjectRow): WorkloadSpec {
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

export function specOf(ctx: CoreContext, project: ProjectRow, row: WorkloadRow): WorkloadSpec {
	const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null));
	if (!parsed.success) throw new ValidationError(`Workload spec for "${project.slug}" is invalid.`);
	return parsed.data;
}

/**
 * D384: `spec` with the variable overrides of `scope` applied. Functions keep the base: their
 * secret references back bindings (FN8), so overrides are refused for them.
 */
export function withEnvScope(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, scope: EnvScope): WorkloadSpec {
	if (scope === 'production' || spec.runtime === 'function') return spec;
	const overrides = ctx.environments.overridesFor(project, scope);
	if (!overrides) return spec;
	const merged = applyEnvOverrides({ env: spec.env, secrets: spec.secrets }, overrides);
	if (merged.env === spec.env && merged.secrets === spec.secrets) return spec;
	return { ...spec, env: merged.env, secrets: merged.secrets };
}

/** The scope whose overrides the running deployment was created with; older rows read as the base. */
export function liveEnvScope(ctx: CoreContext, row: Pick<WorkloadRow, 'deploymentId'>): EnvScope {
	if (!row.deploymentId) return 'production';
	const deployment = ctx.db
		.select({ envScope: deployments.envScope })
		.from(deployments)
		.where(eq(deployments.id, row.deploymentId))
		.get();
	return (deployment?.envScope as EnvScope | null | undefined) ?? 'production';
}

/**
 * Refuse a spec whose variables clash or whose secret references cannot resolve for this
 * project. Activation skips a missing secret, so without this the app would start without it.
 */
export function assertEnvResolvable(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec, pending: Set<string> = new Set()): void {
	const issues = workloadEnvIssues(spec);
	const check = (name: string) => {
		const resolved = ctx.secrets.resolve(project.orgId, project.id, name);
		if (!resolved) issues.push(`Secret ${name} does not exist for this project or the organisation.`);
	};
	for (const ref of spec.secrets) {
		if (pending.has(ref.name) && ref.version === undefined) continue;
		const resolved = ctx.secrets.resolve(project.orgId, project.id, ref.name);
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
export function assertRunnerResolvable(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec): void {
	if (!spec.runner) return;
	if (spec.runner.auth.method === 'installation') {
		if (!ctx.githubApp.hasInstallationFor(project.orgId, spec.runner.owner))
			throw new ValidationError(
				`Yoal's GitHub App is not installed on ${spec.runner.owner} for this organisation. Install it from Settings → GitHub & Git, or use a token.`,
			);
		return;
	}
	const missing = githubRunnerSecretNames(spec.runner).filter(
		(name) => !ctx.secrets.resolve(project.orgId, project.id, name),
	);
	if (missing.length > 0)
		throw new ValidationError(
			`Runner credential secret ${missing.join(', ')} does not exist. Create it before deploying.`,
			missing.map((name) => `Secret ${name} does not exist.`),
		);
}

/** The runner pool as GitHub reports it, for the dashboard and `GET .../runners`. */
export async function runnerPool(ctx: CoreContext, principal: Principal, project: ProjectRow): Promise<GithubRunnerPoolView | null> {
	ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
	const row = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	const spec = row ? specOf(ctx, project, row) : projectSpec(ctx, project);
	if (!spec?.runner) return null;
	return ctx.githubRunners.pool(principal, project, spec);
}

export function view(ctx: CoreContext, project: ProjectRow): WorkloadView | null {
	const row = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	return row ? toView(ctx, project, row) : null;
}

export function requireProject(ctx: CoreContext, projectId: string): ProjectRow {
	const row = ctx.db.select().from(projects).where(eq(projects.id, projectId)).get();
	if (!row) throw new NotFoundError('Project');
	return row as ProjectRow;
}

export function toView(ctx: CoreContext, project: ProjectRow, row: WorkloadRow): WorkloadView {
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
