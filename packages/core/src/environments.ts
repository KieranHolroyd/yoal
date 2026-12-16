import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { environments, deployments, projects } from '@yoal/db';
import {
	EMPTY_ENV_OVERRIDES,
	envOverridesEmpty,
	envOverridesIssues,
	envOverridesSaveSchema,
	envOverridesSchema,
	envScopeEnvironment,
	envScopeLabel,
	type EnvOverrides,
	type EnvOverridesSave,
	type EnvScope,
	type EnvScopeView,
	environmentCreateSchema,
	environmentSlugSchema,
	type EnvironmentCreateInput,
	type EnvironmentUpdateInput,
	type EnvironmentView,
	type Principal,
	type WorkloadSpec,
	applyEnvOverrides,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, NotFoundError, ValidationError } from './errors.ts';
import { hashPassword, newId, parseJson } from './util.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import { effectiveAccessMode } from './access.ts';
import type { ProjectRow } from './projects.ts';
import type { DeploymentView } from './deployments.ts';

export type EnvironmentRow = typeof environments.$inferSelect;

/**
 * Named environments (D13, v2). `production` is created lazily for every project and keeps the
 * bare `<slug>.<contentDomain>` host. Other environments are single-label subdomains so the
 * wildcard certificate still covers them (D14): `<slug>--<env>.<contentDomain>`.
 */
export class EnvironmentService {
	constructor(private readonly ctx: CoreContext) {}

	get contentDomain(): string {
		return this.ctx.config.contentDomain;
	}

	hostFor(project: Pick<ProjectRow, 'slug'>, environment: Pick<EnvironmentRow, 'slug' | 'isProduction'> | null): string {
		if (!environment || environment.isProduction) return `${project.slug}.${this.contentDomain}`;
		return `${project.slug}--${environment.slug}.${this.contentDomain}`;
	}

	view(
		project: Pick<ProjectRow, 'slug'> &
			Partial<Pick<ProjectRow, 'productionPasswordHash' | 'productionAccessPolicyId'>>,
		row: EnvironmentRow,
	): EnvironmentView {
		const policyId = row.isProduction
			? (project.productionAccessPolicyId ?? null)
			: (row.accessPolicyId ?? null);
		return {
			id: row.id,
			projectId: row.projectId,
			projectSlug: project.slug,
			name: row.name,
			slug: row.slug,
			isProduction: row.isProduction,
			access: effectiveAccessMode(row.access, policyId),
			accessPolicyId: policyId,
			passwordSet: row.isProduction ? Boolean(project.productionPasswordHash) : Boolean(row.passwordHash),
			host: this.hostFor(project, row),
			deploymentId: row.deploymentId,
			createdAt: new Date(row.createdAt).toISOString(),
		};
	}

	rows(projectId: string): EnvironmentRow[] {
		return this.ctx.db
			.select()
			.from(environments)
			.where(eq(environments.projectId, projectId))
			.orderBy(asc(environments.createdAt))
			.all();
	}

	/** Batch-fetch environments for many projects in one query, preserving creation order per project. */
	rowsForProjects(projectIds: readonly string[]): Map<string, EnvironmentRow[]> {
		const grouped = new Map<string, EnvironmentRow[]>();
		const uniqueIds = [...new Set(projectIds)];
		if (uniqueIds.length === 0) return grouped;
		for (let i = 0; i < uniqueIds.length; i += 400) {
			const chunk = uniqueIds.slice(i, i + 400);
			const rows = this.ctx.db
				.select()
				.from(environments)
				.where(inArray(environments.projectId, chunk))
				.orderBy(asc(environments.createdAt))
				.all();
			for (const row of rows) {
				const list = grouped.get(row.projectId) ?? [];
				list.push(row);
				grouped.set(row.projectId, list);
			}
		}
		return grouped;
	}

	/** Idempotent: deployment and desired-state paths call this without a separate migration step. */
	ensureProduction(project: ProjectRow): EnvironmentRow {
		const existing = this.ctx.db
			.select()
			.from(environments)
			.where(and(eq(environments.projectId, project.id), eq(environments.isProduction, true)))
			.get();
		if (existing) return existing;
		const now = this.ctx.now();
		const row: EnvironmentRow = {
			id: newId('env_'),
			orgId: project.orgId,
			projectId: project.id,
			name: 'Production',
			slug: 'production',
			isProduction: true,
			access: project.productionAccess,
			accessPolicyId: project.productionAccessPolicyId ?? null,
			// Production follows the project's production password; this column stays unused.
			passwordHash: null,
			deploymentId: project.productionDeploymentId,
			// Production is the base; it never carries overrides (D384).
			envOverridesJson: null,
			createdAt: now,
			updatedAt: now,
		};
		this.ctx.db.insert(environments).values(row).run();
		return row;
	}

	/** Environment a deployment belongs to; legacy v1 rows have none, so they read as production. */
	forDeployment(project: ProjectRow, deploymentId: string): EnvironmentRow {
		const deployment = this.ctx.db
			.select({ environmentId: deployments.environmentId })
			.from(deployments)
			.where(eq(deployments.id, deploymentId))
			.get();
		const byId = deployment?.environmentId
			? this.ctx.db.select().from(environments).where(eq(environments.id, deployment.environmentId)).get()
			: undefined;
		return byId ?? this.ensureProduction(project);
	}

	list(principal: Principal, project: ProjectRow): EnvironmentView[] {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		this.ensureProduction(project);
		return this.rows(project.id).map((row) => this.view(project, row));
	}

	create(principal: Principal, project: ProjectRow, input: EnvironmentCreateInput): EnvironmentView {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		this.ensureProduction(project);
		const parsed = environmentCreateSchema.parse(input);
		const derived = parsed.slug ?? slugify(parsed.name);
		if (!derived) throw new ValidationError('Environment names need at least one letter or digit.');
		// Derived slugs get the same reserved-name and format checks as an explicit slug (e.g. `S3` → `s3`).
		const slug = environmentSlugSchema.parse(derived);
		if (slug === 'production') throw new ConflictError('The production environment is built in.');
		// The host `<project>--<env>` is one DNS label (max 63 characters); reject what would overflow it.
		if (project.slug.length + 2 + slug.length > 63)
			throw new ValidationError('Shorten the environment name or the project slug so the environment host fits in 63 characters.');
		const clash = this.rows(project.id).find((row) => row.slug === slug);
		if (clash) throw new ConflictError(`An environment named "${slug}" already exists.`);
		const access = parsed.access ?? effectiveAccessMode(project.previewAccess, project.previewAccessPolicyId);
		if (access === 'access' && !parsed.policyId && !project.previewAccessPolicyId)
			throw new ValidationError('Choose a Yoal Access policy for this environment.');
		const policyId =
			access === 'access'
				? (parsed.policyId ?? project.previewAccessPolicyId ?? null)
				: null;
		let passwordHash: string | null = null;
		if (access === 'password') {
			if (parsed.password) passwordHash = hashPassword(parsed.password);
			// An environment that inherits password-protected previews inherits their password too.
			else if (!parsed.access && project.previewPasswordHash) passwordHash = project.previewPasswordHash;
			else throw new ValidationError('A password is required for password mode.');
		}
		const now = this.ctx.now();
		const row: EnvironmentRow = {
			id: newId('env_'),
			orgId: project.orgId,
			projectId: project.id,
			name: parsed.name,
			slug,
			isProduction: false,
			access: access === 'access' ? 'platform' : access,
			accessPolicyId: policyId,
			passwordHash,
			deploymentId: null,
			envOverridesJson: null,
			createdAt: now,
			updatedAt: now,
		};
		this.ctx.db.insert(environments).values(row).run();
		this.ctx.audit.record({
			principal,
			action: 'environment.create',
			resource: 'environment',
			resourceId: row.id,
			args: { project: project.slug, slug, name: parsed.name },
			result: 'ok',
		});
		this.ctx.projects.bump(project.orgId);
		return this.view(project, row);
	}

	update(principal: Principal, project: ProjectRow, slug: string, input: EnvironmentUpdateInput): EnvironmentView {
		const row = this.requireRow(project, slug);
		this.ctx.iam.require(principal, 'project:update', {
			type: 'environment',
			id: row.id,
			projectId: project.id,
		});
		if (row.isProduction) throw new ConflictError('The production environment cannot be renamed.');
		const access =
			input.access ?? effectiveAccessMode(row.access, row.accessPolicyId ?? null);
		const policyId =
			access === 'access'
				? (input.policyId !== undefined ? input.policyId : (row.accessPolicyId ?? null))
				: null;
		if (access === 'access' && !policyId)
			throw new ValidationError('Choose a Yoal Access policy for this environment.');
		// The environment's own password; other scopes are never touched.
		let passwordHash = row.passwordHash;
		if (access !== 'password') passwordHash = null;
		else if (input.password) passwordHash = hashPassword(input.password);
		else if (row.access !== 'password' || !row.passwordHash)
			throw new ValidationError('A password is required for password mode.');
		const next = {
			...row,
			name: input.name ?? row.name,
			access: access === 'access' ? 'platform' : access,
			accessPolicyId: policyId,
			passwordHash,
		};
		this.ctx.db
			.update(environments)
			.set({
				name: next.name,
				access: access === 'access' ? 'platform' : access,
				accessPolicyId: policyId,
				passwordHash,
				updatedAt: this.ctx.now(),
			})
			.where(eq(environments.id, row.id))
			.run();
		if (input.access !== undefined || input.password || input.policyId !== undefined)
			this.ctx.audit.record({
				principal,
				action: 'environment.set_access',
				resource: 'environment',
				resourceId: row.id,
				args: { project: project.slug, slug, mode: access, policyId, passwordChanged: Boolean(input.password) },
				result: 'ok',
			});
		this.ctx.projects.bump(project.orgId);
		return this.view(project, next);
	}

	remove(principal: Principal, project: ProjectRow, slug: string): void {
		const row = this.requireRow(project, slug);
		this.ctx.iam.require(principal, 'project:update', {
			type: 'environment',
			id: row.id,
			projectId: project.id,
		});
		if (row.isProduction) throw new ConflictError('The production environment cannot be deleted.');
		const used = this.ctx.db
			.select({ id: deployments.id })
			.from(deployments)
			.where(and(eq(deployments.environmentId, row.id), ne(deployments.status, 'deleted')))
			.limit(1)
			.get();
		if (used)
			throw new ConflictError('Delete the deployments in this environment before removing it.');
		this.ctx.db.delete(environments).where(eq(environments.id, row.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'environment.delete',
			resource: 'environment',
			resourceId: row.id,
			args: { project: project.slug, slug },
			result: 'ok',
		});
		this.ctx.projects.bump(project.orgId);
	}

	/**
	 * Point this environment at a deployment. Delegates to the deployment service so permissions,
	 * production history and retention stay in one place.
	 */
	promote(
		principal: Principal,
		project: ProjectRow,
		slug: string,
		deploymentId: string,
	): Promise<DeploymentView> {
		const row = this.requireRow(project, slug);
		this.ctx.iam.require(principal, 'deployment:promote', {
			type: 'environment',
			id: row.id,
			projectId: project.id,
		});
		return this.ctx.deployments.promote(principal, project, deploymentId, slug);
	}

	/** Walk back this environment's pointer (production uses promotion history). */
	rollback(principal: Principal, project: ProjectRow, slug: string): Promise<DeploymentView> {
		const row = this.requireRow(project, slug);
		this.ctx.iam.require(principal, 'deployment:rollback', {
			type: 'environment',
			id: row.id,
			projectId: project.id,
		});
		return this.ctx.deployments.rollback(principal, project, slug);
	}

	/** Move an environment's pointer; production mirrors `projects.productionDeploymentId`. */
	setDeployment(row: EnvironmentRow, deploymentId: string | null): void {
		this.ctx.db
			.update(environments)
			.set({ deploymentId, updatedAt: this.ctx.now() })
			.where(eq(environments.id, row.id))
			.run();
	}

	// ------------------------------------------------------------ variable overrides (D384)

	/**
	 * The overrides a scope applies on top of the base variables; null for production (the base)
	 * and for a scope with none. A stored document that no longer parses reads as none, so a bad
	 * row can never stop a deploy.
	 */
	overridesFor(project: Pick<ProjectRow, 'id' | 'previewEnvOverridesJson'>, scope: EnvScope): EnvOverrides | null {
		if (scope === 'production') return null;
		let json: string | null | undefined = null;
		if (scope === 'preview') {
			json = project.previewEnvOverridesJson;
		} else {
			const slug = envScopeEnvironment(scope);
			if (!slug) return null;
			json = this.ctx.db
				.select({ envOverridesJson: environments.envOverridesJson })
				.from(environments)
				.where(and(eq(environments.projectId, project.id), eq(environments.slug, slug)))
				.get()?.envOverridesJson;
		}
		if (!json) return null;
		const parsed = envOverridesSchema.safeParse(parseJson<unknown>(json, null));
		if (!parsed.success || envOverridesEmpty(parsed.data)) return null;
		return parsed.data;
	}

	/** Every scope the Variables view offers: production (the base), previews, then each environment. */
	scopes(principal: Principal, project: ProjectRow): EnvScopeView[] {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		this.ensureProduction(project);
		const views: EnvScopeView[] = [
			{ scope: 'production', label: 'Production', host: this.hostFor(project, null), overrides: EMPTY_ENV_OVERRIDES },
			{ scope: 'preview', label: 'Previews', host: null, overrides: this.overridesFor(project, 'preview') ?? EMPTY_ENV_OVERRIDES },
		];
		for (const row of this.rows(project.id)) {
			if (row.isProduction) continue;
			const scope: EnvScope = `env:${row.slug}`;
			views.push({
				scope,
				label: envScopeLabel(scope, row.name),
				host: this.hostFor(project, row),
				overrides: this.overridesFor(project, scope) ?? EMPTY_ENV_OVERRIDES,
			});
		}
		return views;
	}

	/**
	 * Replace one scope's overrides. New secret values are written as project secrets first (as the
	 * base Variables save does); everything is validated before the first write. A running app that
	 * was deployed to this scope restarts with the result; other deployments keep their snapshot (D17).
	 */
	async setOverrides(principal: Principal, project: ProjectRow, input: EnvOverridesSave): Promise<{ restarted: boolean }> {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const parsed = envOverridesSaveSchema.parse(input);
		const { scope, newSecrets, ...rest } = parsed;
		const overrides: EnvOverrides = rest;
		if (scope === 'production')
			throw new ValidationError('Production uses the base variables. Edit them without choosing an environment.');
		const runtime = effectiveRuntime(project);
		if (runtime === 'static') throw new ValidationError(`Project "${project.slug}" is static and has no environment variables.`);
		if (runtime === 'function')
			throw new ValidationError('Functions take their variables from their bindings; per-environment overrides are not supported for them.');
		const environment = scope === 'preview' ? null : this.requireRow(project, envScopeEnvironment(scope)!);
		const issues = envOverridesIssues(overrides);
		if (issues.length > 0) throw new ValidationError(issues.join(' '), issues);
		for (const secret of newSecrets) {
			this.ctx.secrets.requireWrite(principal, { name: secret.name, projectId: project.id });
			// A new version of an existing secret would also become "latest" for every other scope,
			// production included. Per-environment values need a secret of their own.
			if (this.ctx.secrets.resolve(project.orgId, project.id, secret.name))
				throw new ValidationError(
					`Secret ${secret.name} already exists, and a new value would change it everywhere. Reference it with a pinned version, or create a differently named secret for this environment.`,
				);
		}
		const pending = new Set<string>();
		for (const secret of newSecrets) {
			if (pending.has(secret.name)) throw new ValidationError(`Secret ${secret.name} is set more than once.`);
			pending.add(secret.name);
		}
		// The merged result must be a valid spec whose references resolve, like a base save.
		const base = this.ctx.workloads.projectSpec(project);
		if (base) {
			const merged = this.mergedSpec(base, overrides);
			this.ctx.workloads.checkEnvResolvable(project, merged, pending);
		} else {
			for (const ref of overrides.secrets)
				if (!pending.has(ref.name) && !this.ctx.secrets.resolve(project.orgId, project.id, ref.name))
					throw new ValidationError(`Secret ${ref.name} does not exist for this project or the organisation.`);
		}
		for (const secret of newSecrets)
			await this.ctx.secrets.set(principal, { name: secret.name, value: secret.value, projectId: project.id });
		const json = envOverridesEmpty(overrides) ? null : JSON.stringify(overrides);
		const now = this.ctx.now();
		if (environment)
			this.ctx.db.update(environments).set({ envOverridesJson: json, updatedAt: now }).where(eq(environments.id, environment.id)).run();
		else this.ctx.db.update(projects).set({ previewEnvOverridesJson: json, updatedAt: now }).where(eq(projects.id, project.id)).run();
		// Names only: values never reach the audit log.
		this.ctx.audit.record({
			principal,
			action: 'environment.set_variables',
			resource: environment ? 'environment' : 'project',
			resourceId: environment?.id ?? project.id,
			args: {
				project: project.slug,
				scope,
				env: Object.keys(overrides.env).sort(),
				secrets: overrides.secrets.map((ref) => ref.name).sort(),
				unset: [...overrides.unset].sort(),
				newSecrets: newSecrets.map((secret) => secret.name).sort(),
			},
			result: 'ok',
		});
		const fresh = this.ctx.db.select().from(projects).where(eq(projects.id, project.id)).get() ?? project;
		const restarted = this.ctx.workloads.refreshLiveEnv(fresh as ProjectRow, scope);
		this.ctx.projects.bump(project.orgId);
		return { restarted };
	}

	private mergedSpec(base: WorkloadSpec, overrides: EnvOverrides): WorkloadSpec {
		const merged = applyEnvOverrides({ env: base.env, secrets: base.secrets }, overrides);
		return { ...base, env: merged.env, secrets: merged.secrets };
	}

	requireRow(project: ProjectRow, slug: string): EnvironmentRow {
		const row = this.ctx.db
			.select()
			.from(environments)
			.where(and(eq(environments.projectId, project.id), eq(environments.slug, slug)))
			.get();
		if (!row) throw new NotFoundError('Environment');
		return row;
	}
}

function slugify(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 30)
		.replace(/-+$/g, '');
}
