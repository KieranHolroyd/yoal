import { and, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { databaseBackups, databases, deployments, environments, gitSources, previewSettings, projects, pullRequestPreviews } from '@yoal/db';
import {
	BUN_DEFAULT_COMMAND,
	contentUrl,
	previewEnvironmentSlug,
	previewName,
	previewPathsMatch,
	previewSettingsSchema,
	previewSettingsUpdateSchema,
	processIdleStopIssue,
	workloadSpecSchema,
	type Principal,
	type PreviewProvider,
	type PreviewSettings,
	type PreviewSettingsView,
	type PreviewStrategy,
	type PullRequestPreviewState,
	type PullRequestPreviewView,
	type WorkloadSpec,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, NotFoundError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { newId } from './util.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import type { ProjectRow } from './projects.ts';
import type { BuildRow, GitSourceRow } from './builds.ts';
import type { ForgePullRequestEvent } from './forges/events.ts';
import type { RepositoryIdentity } from './forges/router.ts';

export type PreviewRow = typeof pullRequestPreviews.$inferSelect;
type SettingsRow = typeof previewSettings.$inferSelect;

/** Actions that build the head commit; `closed` tears down; everything else is ignored. */
const BUILD_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);
const DEFAULT_SETTINGS: PreviewSettings = previewSettingsSchema.parse({});
const SLUG_MAX = 40;

/** Status context on the head commit: one per project, like `yoal-build/<project>`. */
export function previewStatusContext(projectSlug: string): string {
	return `yoal-preview/${projectSlug}`;
}

/** `<slug>-pr-<n>` cut to the slug limit; the suffix always survives. */
export function previewAppSlug(projectSlug: string, number: number): string {
	const suffix = `-pr-${number}`;
	return `${projectSlug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/** A branch database's name: `<source>-pr-<n>`, within the 40-character name limit. */
export function branchDatabaseName(sourceName: string, number: number): string {
	return previewAppSlug(sourceName, number);
}

/**
 * Pull request preview environments (D400–D409, docs/GITHUB.md §8, docs/FORGES.md §8).
 *
 * Events arrive from the GitHub App and forge connections already normalised to GitHub's
 * vocabulary (`opened`, `synchronize`, `reopened`, `closed`). For every project whose git source
 * names the repository and whose "Preview pull requests" setting is on:
 *
 * - open/push: apply the gates (bots, forks, watch paths), ensure the preview target (the
 *   `pr-<n>` environment of a static site, or a preview app for a process or container project),
 *   branch the attached databases for a trusted preview app, then queue a build of the head
 *   commit that deploys into that target;
 * - every transition: one commit status `yoal-preview/<project>`, one comment edited in place,
 *   and a forge deployment `<project>-pr-<n>` once the preview is ready;
 * - close/merge (or a manual teardown): cancel builds, delete the environment's deployments and
 *   the environment, purge the preview app, drop branch databases, mark the deployment inactive.
 *
 * Every forge call is best effort: a missing permission costs the comment, never the preview.
 */
export class PreviewService {
	constructor(private readonly ctx: CoreContext) {}

	private system(orgId: string): Principal {
		return buildSystemPrincipal('system:pr-preview', orgId);
	}

	// -------------------------------------------------------------------------------- settings

	settings(principal: Principal, project: ProjectRow): PreviewSettingsView {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		return this.settingsView(project, this.settingsRow(project.id));
	}

	updateSettings(principal: Principal, project: ProjectRow, raw: unknown): PreviewSettingsView {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		if (this.previewAppParent(project.id))
			throw new ValidationError('This is a pull request preview app; set previews on the project it previews.');
		const input = previewSettingsUpdateSchema.parse(raw);
		const current = this.effectiveSettings(this.settingsRow(project.id));
		const next = previewSettingsSchema.parse({ ...current, ...input });
		const values = {
			orgId: project.orgId,
			enabled: next.enabled,
			watchPathsJson: JSON.stringify(next.watchPaths),
			allowBots: next.allowBots,
			allowForks: next.allowForks,
			branchDatabases: next.branchDatabases,
			maxBranchDatabases: next.maxBranchDatabases,
			idleStopSeconds: next.idleStopSeconds,
			updatedBy: principal.userId,
			updatedAt: this.ctx.now(),
		};
		this.ctx.db
			.insert(previewSettings)
			.values({ projectId: project.id, ...values })
			.onConflictDoUpdate({ target: previewSettings.projectId, set: values })
			.run();
		this.ctx.audit.record({
			principal,
			action: 'preview.settings',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, ...next },
			result: 'ok',
		});
		return this.settingsView(project, this.settingsRow(project.id));
	}

	private settingsRow(projectId: string): SettingsRow | undefined {
		return this.ctx.db.select().from(previewSettings).where(eq(previewSettings.projectId, projectId)).get();
	}

	private effectiveSettings(row: SettingsRow | undefined): PreviewSettings {
		if (!row) return { ...DEFAULT_SETTINGS };
		let watchPaths: string[] = [];
		try {
			const parsed = JSON.parse(row.watchPathsJson) as unknown;
			if (Array.isArray(parsed)) watchPaths = parsed.filter((entry): entry is string => typeof entry === 'string');
		} catch {
			watchPaths = [];
		}
		return {
			enabled: row.enabled,
			watchPaths,
			allowBots: row.allowBots,
			allowForks: row.allowForks,
			branchDatabases: row.branchDatabases,
			maxBranchDatabases: row.maxBranchDatabases,
			idleStopSeconds: row.idleStopSeconds,
		};
	}

	private settingsView(project: ProjectRow, row: SettingsRow | undefined): PreviewSettingsView {
		const strategy = this.strategyFor(project);
		const hasGitSource = Boolean(this.ctx.db.select({ id: gitSources.id }).from(gitSources).where(eq(gitSources.projectId, project.id)).get());
		return {
			...this.effectiveSettings(row),
			projectSlug: project.slug,
			strategy: strategy.strategy,
			unsupportedReason: strategy.reason,
			hasGitSource,
			updatedAt: row ? new Date(row.updatedAt).toISOString() : null,
		};
	}

	/**
	 * What a preview of this project is (D401). A static site gets an environment: every deployment
	 * serves on its own. Process and container apps run one workload per project, so a preview
	 * deployed into the project would replace the running app; they get a preview app instead.
	 */
	strategyFor(project: ProjectRow): { strategy: PreviewStrategy; reason: string | null } {
		const runtime = effectiveRuntime(project);
		if (runtime === 'static') return { strategy: 'environment', reason: null };
		if (runtime === 'function')
			return { strategy: 'unsupported', reason: 'Functions are not previewed yet: a function preview needs its own function workload (D401).' };
		if (runtime === 'compose')
			return { strategy: 'unsupported', reason: 'Compose stacks are not previewed yet: a stack holds host ports a second copy cannot share (D401).' };
		let spec: WorkloadSpec | null = null;
		try {
			spec = this.ctx.workloads.projectSpec(project);
		} catch {
			return { strategy: 'unsupported', reason: 'The project workload spec is invalid.' };
		}
		if (spec?.runner) return { strategy: 'unsupported', reason: 'Runner projects are not previewed.' };
		if (runtime === 'container' && !spec?.image) return { strategy: 'unsupported', reason: 'The container project has no image yet.' };
		return { strategy: 'app', reason: null };
	}

	// ----------------------------------------------------------------------------------- lists

	list(principal: Principal, project: ProjectRow, options: { includeClosed?: boolean } = {}): PullRequestPreviewView[] {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		const rows = this.ctx.db
			.select()
			.from(pullRequestPreviews)
			.where(
				and(
					eq(pullRequestPreviews.projectId, project.id),
					options.includeClosed === false ? ne(pullRequestPreviews.state, 'closed') : undefined,
				),
			)
			.orderBy(desc(pullRequestPreviews.updatedAt))
			.all();
		return rows.map((row) => this.view(project, row));
	}

	get(principal: Principal, project: ProjectRow, number: number): PullRequestPreviewView {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		const row = this.find(project.id, number);
		if (!row) throw new NotFoundError('Pull request preview');
		return this.view(project, row);
	}

	/** Preview apps of an org, hidden from the project list (they show under their project). */
	previewAppIds(orgId: string): Set<string> {
		const rows = this.ctx.db
			.select({ id: pullRequestPreviews.previewProjectId })
			.from(pullRequestPreviews)
			.where(and(eq(pullRequestPreviews.orgId, orgId), isNotNull(pullRequestPreviews.previewProjectId)))
			.all();
		return new Set(rows.map((row) => row.id).filter((id): id is string => Boolean(id)));
	}

	/** The project a preview app previews, or null for an ordinary project. */
	previewAppParent(projectId: string): string | null {
		return (
			this.ctx.db
				.select({ projectId: pullRequestPreviews.projectId })
				.from(pullRequestPreviews)
				.where(eq(pullRequestPreviews.previewProjectId, projectId))
				.get()?.projectId ?? null
		);
	}

	private find(projectId: string, number: number): PreviewRow | undefined {
		return this.ctx.db
			.select()
			.from(pullRequestPreviews)
			.where(and(eq(pullRequestPreviews.projectId, projectId), eq(pullRequestPreviews.number, number)))
			.get();
	}

	private row(id: string): PreviewRow | undefined {
		return this.ctx.db.select().from(pullRequestPreviews).where(eq(pullRequestPreviews.id, id)).get();
	}

	private databaseIds(row: PreviewRow): string[] {
		try {
			const parsed = JSON.parse(row.databaseIdsJson) as unknown;
			return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
		} catch {
			return [];
		}
	}

	view(project: ProjectRow, row: PreviewRow): PullRequestPreviewView {
		const environment = row.environmentId
			? this.ctx.db.select({ slug: environments.slug }).from(environments).where(eq(environments.id, row.environmentId)).get()
			: undefined;
		const app = row.previewProjectId
			? this.ctx.db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, row.previewProjectId)).get()
			: undefined;
		const ids = this.databaseIds(row);
		const names = ids.length
			? this.ctx.db.select({ name: databases.name }).from(databases).where(inArray(databases.id, ids)).all().map((entry) => entry.name)
			: [];
		const iso = (value: number | null) => (value ? new Date(value).toISOString() : null);
		return {
			id: row.id,
			projectSlug: project.slug,
			provider: row.provider,
			number: row.number,
			title: row.title,
			pullRequestUrl: row.pullRequestUrl,
			headRef: row.headRef,
			baseRef: row.baseRef,
			headSha: row.headSha,
			author: row.author,
			trusted: row.trusted,
			state: row.state,
			message: row.message,
			strategy: row.strategy,
			previewUrl: row.previewUrl,
			environmentSlug: environment?.slug ?? (row.strategy === 'environment' && row.state !== 'closed' ? previewEnvironmentSlug(row.number) : null),
			previewProjectSlug: app?.slug ?? null,
			databases: names,
			buildId: row.buildId,
			deploymentId: row.deploymentId,
			createdAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
			closedAt: iso(row.closedAt),
		};
	}

	// ---------------------------------------------------------------------------------- events

	/**
	 * A pull/merge request event from the GitHub App or a forge connection (already verified).
	 * Returns the ids of previews it touched. Never throws for one project: a refusal is recorded
	 * on that preview and reported on the pull request.
	 */
	async handlePullRequest(orgId: string, identity: RepositoryIdentity, provider: PreviewProvider, event: ForgePullRequestEvent): Promise<string[]> {
		const candidates = this.ctx.db
			.select({ source: gitSources, project: projects, settings: previewSettings })
			.from(gitSources)
			.innerJoin(projects, eq(projects.id, gitSources.projectId))
			.innerJoin(previewSettings, eq(previewSettings.projectId, gitSources.projectId))
			.where(and(eq(gitSources.orgId, orgId), eq(gitSources.enabled, true), eq(previewSettings.enabled, true)))
			.all()
			.filter(({ source, project }) => !project.deletedAt && this.ctx.git.identity(orgId, source.repoUrl) === identity);
		const touched: string[] = [];
		for (const { source, project, settings } of candidates) {
			try {
				const id = await this.handleOne(project as ProjectRow, source, this.effectiveSettings(settings), provider, event);
				if (id) touched.push(id);
			} catch (error) {
				console.warn(`[previews] ${project.slug}#${event.number}: ${(error as Error).message}`);
			}
		}
		return touched;
	}

	private async handleOne(
		project: ProjectRow,
		source: GitSourceRow,
		settings: PreviewSettings,
		provider: PreviewProvider,
		event: ForgePullRequestEvent,
	): Promise<string | null> {
		if (event.action === 'closed') {
			const existing = this.find(project.id, event.number);
			if (!existing || existing.state === 'closed') return null;
			await this.teardown(project, existing, event.merged ? 'The pull request was merged.' : 'The pull request was closed.');
			return existing.id;
		}
		if (!BUILD_ACTIONS.has(event.action)) return null;

		const row = this.upsertFromEvent(project, source, provider, event);
		if (event.authorIsBot && !settings.allowBots)
			return this.finish(project, row, 'skipped', 'Opened by a bot. Turn on "Build bot pull requests" to preview it.', { report: false });
		if (!row.trusted && !settings.allowForks)
			return this.finish(
				project,
				row,
				'refused',
				'This pull request comes from a fork. Fork previews are off: untrusted code gets no preview unless the project allows it.',
			);
		const strategy = this.strategyFor(project);
		if (strategy.strategy === 'unsupported') return this.finish(project, row, 'refused', strategy.reason ?? 'This project cannot be previewed.');
		if (settings.watchPaths.length > 0) {
			const files = await this.ctx.git.pullRequestFiles(project.orgId, source.repoUrl, event.number);
			if (!previewPathsMatch(settings.watchPaths, files))
				return this.finish(project, row, 'skipped', `No watched path changed (${settings.watchPaths.join(', ')}); the build was skipped.`);
		}

		let target: ProjectRow = project;
		let note: string | null = null;
		try {
			if (strategy.strategy === 'environment') this.ensureEnvironment(project, row);
			else {
				const app = await this.ensurePreviewApp(project, row, settings);
				target = app.project;
				note = app.note;
				if (settings.branchDatabases && row.trusted) note = [note, await this.ensureBranchDatabases(project, target, row, settings)].filter(Boolean).join(' ') || null;
				else if (settings.branchDatabases) note = [note, 'Untrusted pull requests never get a branch database.'].filter(Boolean).join(' ');
			}
			const build = this.ctx.builds.queuePreview(target, source, {
				previewId: row.id,
				ref: event.fetchRef,
				commitSha: event.headSha,
				message: event.title ? `PR #${event.number}: ${event.title}` : `PR #${event.number}`,
			});
			this.patch(row.id, { buildId: build.id, state: 'queued', message: note });
		} catch (error) {
			return this.finish(project, this.row(row.id) ?? row, 'refused', (error as Error).message);
		}
		await this.report(project, this.row(row.id)!);
		return row.id;
	}

	private upsertFromEvent(project: ProjectRow, source: GitSourceRow, provider: PreviewProvider, event: ForgePullRequestEvent): PreviewRow {
		const now = this.ctx.now();
		const existing = this.find(project.id, event.number);
		const fields = {
			provider,
			repoUrl: source.repoUrl,
			fullName: event.fullName,
			title: event.title?.slice(0, 500) ?? null,
			pullRequestUrl: event.url ?? existing?.pullRequestUrl ?? null,
			headRef: event.headRef,
			baseRef: event.baseRef,
			headSha: event.headSha,
			author: event.author ?? existing?.author ?? event.actor,
			trusted: event.sameRepository,
			strategy: this.strategyFor(project).strategy,
			updatedAt: now,
		};
		if (existing) {
			this.ctx.db
				.update(pullRequestPreviews)
				.set({ ...fields, closedAt: null, ...(existing.state === 'closed' ? { state: 'queued' as const, previewUrl: null, deploymentId: null } : {}) })
				.where(eq(pullRequestPreviews.id, existing.id))
				.run();
			return this.row(existing.id)!;
		}
		const row: PreviewRow = {
			id: newId('prv_'),
			orgId: project.orgId,
			projectId: project.id,
			number: event.number,
			...fields,
			state: 'queued',
			message: null,
			environmentId: null,
			previewProjectId: null,
			databaseIdsJson: '[]',
			buildId: null,
			deploymentId: null,
			previewUrl: null,
			commentId: null,
			forgeDeploymentId: null,
			createdAt: now,
			closedAt: null,
		};
		this.ctx.db.insert(pullRequestPreviews).values(row).run();
		this.ctx.audit.record({
			action: 'preview.create',
			resource: 'project',
			resourceId: project.id,
			orgId: project.orgId,
			args: { project: project.slug, number: event.number, provider, trusted: event.sameRepository },
			result: 'ok',
		});
		return row;
	}

	private patch(id: string, values: Partial<PreviewRow>): void {
		this.ctx.db
			.update(pullRequestPreviews)
			.set({ ...values, updatedAt: this.ctx.now() })
			.where(eq(pullRequestPreviews.id, id))
			.run();
	}

	private async finish(
		project: ProjectRow,
		row: PreviewRow,
		state: PullRequestPreviewState,
		message: string,
		options: { report?: boolean } = {},
	): Promise<string> {
		this.patch(row.id, { state, message });
		if (options.report !== false) await this.report(project, this.row(row.id)!);
		return row.id;
	}

	// --------------------------------------------------------------------------------- targets

	/** The `pr-<n>` environment, created on first use with the project's preview access (D402). */
	private ensureEnvironment(project: ProjectRow, row: PreviewRow): void {
		if (row.environmentId && this.ctx.db.select({ id: environments.id }).from(environments).where(eq(environments.id, row.environmentId)).get()) return;
		const slug = previewEnvironmentSlug(row.number);
		let environment = this.ctx.db
			.select()
			.from(environments)
			.where(and(eq(environments.projectId, project.id), eq(environments.slug, slug)))
			.get();
		if (!environment) {
			const created = this.ctx.environments.create(this.system(project.orgId), project, { name: `PR #${row.number}`, slug });
			environment = this.ctx.db.select().from(environments).where(eq(environments.id, created.id)).get();
		}
		if (!environment) throw new ConflictError(`The ${slug} environment could not be created.`);
		this.patch(row.id, { environmentId: environment.id });
	}

	/**
	 * The preview app for a process or container project (D401): a hidden project `<slug>-pr-<n>`
	 * running the parent's workload spec with one replica, no secrets, the parent's plain variables
	 * only for a trusted pull request, its own workload identity, and idle stop for process apps
	 * that can scale to zero (D121). Access copies the parent's preview access. The spec is
	 * refreshed on every push so a change to the parent reaches open previews.
	 */
	private async ensurePreviewApp(project: ProjectRow, row: PreviewRow, settings: PreviewSettings): Promise<{ project: ProjectRow; note: string | null }> {
		const spec = this.previewSpec(project, row.trusted, settings);
		let app = row.previewProjectId
			? (this.ctx.db.select().from(projects).where(eq(projects.id, row.previewProjectId)).get() as ProjectRow | undefined)
			: undefined;
		if (app?.deletedAt) app = undefined;
		if (!app) {
			const slug = previewAppSlug(project.slug, row.number);
			const clash = this.ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).get();
			if (clash) throw new ConflictError(`The preview app name "${slug}" is taken by another project.`);
			const created = await this.ctx.projects.create(this.system(project.orgId), {
				name: `${project.name} · PR #${row.number}`.slice(0, 120),
				slug,
				runtime: effectiveRuntime(project),
				placement: project.placement,
				// Platform sign-in until the parent's preview access is copied below: never public first.
				productionAccess: 'platform',
				previewAccess: 'platform',
			});
			// Hide it from the project list before anything else can read it.
			this.patch(row.id, { previewProjectId: created.id });
			app = this.ctx.db.select().from(projects).where(eq(projects.id, created.id)).get() as ProjectRow;
		}
		const access = {
			productionAccess: project.previewAccess,
			previewAccess: project.previewAccess,
			productionAccessPolicyId: project.previewAccessPolicyId ?? null,
			previewAccessPolicyId: project.previewAccessPolicyId ?? null,
			productionPasswordHash: project.previewPasswordHash ?? null,
			previewPasswordHash: project.previewPasswordHash ?? null,
		};
		this.ctx.db
			.update(projects)
			.set({ ...access, placementJson: project.placementJson, workloadJson: JSON.stringify(spec.spec), updatedAt: this.ctx.now() })
			.where(eq(projects.id, app.id))
			.run();
		this.ctx.projects.bump(project.orgId);
		return { project: { ...app, ...access, workloadJson: JSON.stringify(spec.spec) }, note: spec.note };
	}

	/** The preview app's spec from the parent's (see `ensurePreviewApp`). */
	previewSpec(project: ProjectRow, trusted: boolean, settings: PreviewSettings): { spec: WorkloadSpec; note: string | null } {
		const runtime = effectiveRuntime(project);
		const base =
			this.ctx.workloads.projectSpec(project) ??
			(runtime === 'process' ? workloadSpecSchema.parse({ runtime: 'process', command: [...BUN_DEFAULT_COMMAND] }) : null);
		if (!base) throw new ValidationError(`"${project.slug}" has no workload spec to preview.`);
		const { identity: _identity, idleStopSeconds: _idle, ...rest } = base;
		const notes: string[] = [];
		const spec: WorkloadSpec = workloadSpecSchema.parse({
			...rest,
			replicas: 1,
			secrets: [],
			env: trusted ? base.env : {},
		});
		if (base.secrets.length > 0) notes.push(`Secrets are not copied to previews (${base.secrets.length} left out).`);
		if (!trusted && Object.keys(base.env).length > 0) notes.push('Untrusted pull request: project variables were not copied.');
		if (runtime === 'process' && settings.idleStopSeconds > 0) {
			const issue = processIdleStopIssue(spec);
			if (issue === null) spec.idleStopSeconds = settings.idleStopSeconds;
			else notes.push(`Runs without idle stop: ${issue.message}`);
		} else if (runtime === 'container') notes.push('Container previews run until the pull request closes (idle stop is for process apps, D121).');
		return { spec, note: notes.join(' ') || null };
	}

	/**
	 * Branch each database attached to the parent into the preview app (D405): restore its PITR
	 * window's newest point, or else its latest completed backup, into a new database and attach it
	 * with the same env prefix. Capped per project by `maxBranchDatabases` and by the org's database
	 * quota; over either refuses the preview with a message that says which. Done once per preview.
	 */
	private async ensureBranchDatabases(project: ProjectRow, app: ProjectRow, row: PreviewRow, settings: PreviewSettings): Promise<string | null> {
		const fresh = this.row(row.id) ?? row;
		if (this.databaseIds(fresh).length > 0) return null;
		const system = this.system(project.orgId);
		const attachments = this.ctx.databases.attachments(system, project);
		if (attachments.length === 0) return null;
		const held = this.ctx.db
			.select({ ids: pullRequestPreviews.databaseIdsJson })
			.from(pullRequestPreviews)
			.where(and(eq(pullRequestPreviews.projectId, project.id), ne(pullRequestPreviews.state, 'closed')))
			.all()
			.reduce((sum, entry) => sum + (JSON.parse(entry.ids) as unknown[]).length, 0);
		if (held + attachments.length > settings.maxBranchDatabases)
			throw new ConflictError(
				`Over the branch database cap: ${held} of ${settings.maxBranchDatabases} are in use and this preview needs ${attachments.length}. Close a pull request or raise the cap in the project's Pull requests settings.`,
			);
		const created: string[] = [];
		const lines: string[] = [];
		try {
			for (const attachment of attachments) {
				const name = branchDatabaseName(attachment.databaseName, row.number);
				const existing = this.ctx.db.select().from(databases).where(and(eq(databases.orgId, project.orgId), eq(databases.name, name))).get();
				if (existing && !existing.deletedAt) throw new ConflictError(`A database named "${name}" already exists.`);
				const pitr = this.pitrPoint(system, attachment.databaseName);
				if (pitr) {
					const view = this.ctx.databases.restoreToTimestamp(system, attachment.databaseName, { name, targetTime: pitr });
					created.push(view.id);
					this.ctx.databases.attach(system, app, { database: name, envPrefix: attachment.envPrefix });
					lines.push(`${name} (PITR ${pitr})`);
					continue;
				}
				const backup = this.ctx.db
					.select()
					.from(databaseBackups)
					.where(and(eq(databaseBackups.databaseId, attachment.databaseId), eq(databaseBackups.status, 'ok')))
					.orderBy(desc(databaseBackups.createdAt))
					.get();
				if (!backup)
					throw new ConflictError(`"${attachment.databaseName}" has no completed backup or PITR window to branch from. Take a backup first.`);
				const view = this.ctx.databases.restoreBackup(system, attachment.databaseName, backup.id, { name, project: app.slug, envPrefix: attachment.envPrefix });
				created.push(view.id);
				lines.push(`${name} (backup ${backup.id})`);
			}
		} finally {
			// Whatever was created is recorded, so a refusal half-way is still dropped on close.
			if (created.length) this.patch(row.id, { databaseIdsJson: JSON.stringify(created) });
		}
		return lines.length ? `Branch databases: ${lines.join(', ')}.` : null;
	}

	/** The newest restorable PITR time, or null when PITR is off or has no window. */
	private pitrPoint(system: Principal, name: string): string | null {
		try {
			const status = this.ctx.databases.pitrStatus(system, name);
			return status.enabled && status.recoverableTo ? status.recoverableTo : null;
		} catch {
			return null;
		}
	}

	// ---------------------------------------------------------------------------------- builds

	/** Where a preview build deploys, or null when the preview is closed (the build is dropped). */
	buildTarget(previewId: string): { environment: string | null } | null {
		const row = this.row(previewId);
		if (!row || row.state === 'closed') return null;
		return { environment: row.strategy === 'environment' ? previewEnvironmentSlug(row.number) : null };
	}

	/** A preview build moved (claimed, finished). Updates the preview and reports it. Never throws. */
	async onBuildUpdate(build: BuildRow): Promise<void> {
		try {
			if (!build.previewId) return;
			const row = this.row(build.previewId);
			if (!row || row.state === 'closed') return;
			// A superseded build reports nothing: the newer one owns the preview.
			if (row.buildId && row.buildId !== build.id) return;
			const project = this.ctx.db.select().from(projects).where(eq(projects.id, row.projectId)).get() as ProjectRow | undefined;
			if (!project) return;
			if (build.status === 'building') this.patch(row.id, { state: 'building' });
			else if (build.status === 'succeeded' && build.deploymentId)
				this.patch(row.id, { state: 'ready', deploymentId: build.deploymentId, previewUrl: this.previewUrl(project, row) });
			else if (build.status === 'failed' || build.status === 'cancelled' || build.status === 'succeeded')
				this.patch(row.id, { state: 'failed', message: build.error ?? `Build ${build.status}.` });
			else return;
			await this.report(project, this.row(row.id)!);
		} catch (error) {
			console.warn(`[previews] build ${build.id}: ${(error as Error).message}`);
		}
	}

	private previewUrl(project: ProjectRow, row: PreviewRow): string | null {
		if (row.strategy === 'environment' && row.environmentId) {
			const environment = this.ctx.db.select().from(environments).where(eq(environments.id, row.environmentId)).get();
			return environment ? contentUrl(this.ctx.config.platformOrigin, this.ctx.environments.hostFor(project, environment)) : null;
		}
		if (row.previewProjectId) {
			const app = this.ctx.db.select().from(projects).where(eq(projects.id, row.previewProjectId)).get() as ProjectRow | undefined;
			return app ? this.ctx.projects.view(app).productionUrl : null;
		}
		return null;
	}

	// -------------------------------------------------------------------------------- teardown

	/** Manual teardown from the dashboard, REST or CLI (`project:update`). */
	async remove(principal: Principal, project: ProjectRow, number: number): Promise<PullRequestPreviewView> {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		const row = this.find(project.id, number);
		if (!row) throw new NotFoundError('Pull request preview');
		if (row.state !== 'closed') await this.teardown(project, row, 'Removed from Yoal. The next push to the pull request builds it again.');
		this.ctx.audit.record({
			principal,
			action: 'preview.teardown',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, number },
			result: 'ok',
		});
		return this.view(project, this.row(row.id)!);
	}

	/** Tear down every open preview of a project that is being purged. */
	async purgeForProject(project: ProjectRow): Promise<void> {
		const open = this.ctx.db
			.select()
			.from(pullRequestPreviews)
			.where(and(eq(pullRequestPreviews.projectId, project.id), ne(pullRequestPreviews.state, 'closed')))
			.all();
		for (const row of open) await this.teardown(project, row, 'The project was deleted.');
	}

	/**
	 * Remove everything a preview holds (D406): its builds, the environment's deployments and the
	 * environment (their routes go with them), the preview app (purged with its workload and
	 * routes), and branch databases (deleted and purged). The row stays, `closed`, as history.
	 */
	async teardown(project: ProjectRow, row: PreviewRow, reason: string): Promise<void> {
		const system = this.system(project.orgId);
		const problems: string[] = [];
		// Closed first: a build that finishes from here on is dropped instead of deployed.
		this.patch(row.id, { state: 'closed', closedAt: this.ctx.now(), message: reason });
		this.ctx.builds.cancelForPreview(row.id);
		if (row.environmentId) {
			const environment = this.ctx.db.select().from(environments).where(eq(environments.id, row.environmentId)).get();
			if (environment && !environment.isProduction) {
				const live = this.ctx.db
					.select({ id: deployments.id })
					.from(deployments)
					.where(and(eq(deployments.environmentId, environment.id), ne(deployments.status, 'deleted')))
					.all();
				for (const deployment of live)
					await this.ctx.deployments.delete(system, project, deployment.id).catch((error: Error) => problems.push(error.message));
				try {
					this.ctx.environments.remove(system, project, environment.slug);
				} catch (error) {
					problems.push((error as Error).message);
				}
			}
		}
		if (row.previewProjectId) {
			const app = this.ctx.db.select().from(projects).where(eq(projects.id, row.previewProjectId)).get() as ProjectRow | undefined;
			if (app) await this.ctx.projects.purgeRow(app).catch((error: Error) => problems.push(error.message));
		}
		for (const id of this.databaseIds(row)) {
			const database = this.ctx.db.select().from(databases).where(eq(databases.id, id)).get();
			if (!database) continue;
			try {
				if (!database.deletedAt) this.ctx.databases.delete(system, database.name);
				this.ctx.databases.purgeNow(system, database.name);
			} catch (error) {
				problems.push(`${database.name}: ${(error as Error).message}`);
			}
		}
		if (row.forgeDeploymentId)
			await this.ctx.git.previewDeploymentInactive(project.orgId, row.repoUrl, row.forgeDeploymentId, reason).catch(() => undefined);
		this.patch(row.id, {
			previewUrl: null,
			deploymentId: null,
			message: problems.length ? `${reason} Cleanup left: ${problems.join('; ')}` : reason,
		});
		this.ctx.audit.record({
			action: 'preview.close',
			resource: 'project',
			resourceId: project.id,
			orgId: project.orgId,
			args: { project: project.slug, number: row.number, problems },
			result: problems.length ? 'error' : 'ok',
		});
		this.ctx.projects.bump(project.orgId);
		await this.report(project, this.row(row.id)!);
	}

	// ------------------------------------------------------------------------------- reporting

	/**
	 * One commit status `yoal-preview/<project>`, one comment edited in place, and a forge
	 * deployment `<project>-pr-<n>` once ready (D403). Best effort; ids are kept on the row.
	 */
	private async report(project: ProjectRow, row: PreviewRow): Promise<void> {
		try {
			const view = this.view(project, row);
			const origin = this.ctx.config.platformOrigin.replace(/\/+$/, '');
			const dashboard = `${origin}/projects/${encodeURIComponent(project.slug)}?tab=pulls`;
			const status = statusFor(row.state);
			if (status && /^[0-9a-f]{40}$/i.test(row.headSha))
				await this.ctx.git.commitStatus(project.orgId, row.repoUrl, {
					sha: row.headSha,
					state: status.state,
					context: previewStatusContext(project.slug),
					description: status.description(row),
					targetUrl: row.state === 'ready' && row.previewUrl ? row.previewUrl : dashboard,
				});
			const commentId = await this.ctx.git.pullRequestComment(project.orgId, row.repoUrl, row.number, previewComment(view, dashboard), row.commentId);
			if (commentId && commentId !== row.commentId) this.patch(row.id, { commentId });
			if (row.state === 'ready' && row.previewUrl && /^[0-9a-f]{40}$/i.test(row.headSha)) {
				const deploymentId = await this.ctx.git.previewDeployment(project.orgId, row.repoUrl, {
					sha: row.headSha,
					ref: row.headRef ?? row.headSha,
					environment: previewName(project.slug, row.number),
					description: `Yoal preview of #${row.number}`,
					environmentUrl: row.previewUrl,
					logUrl: dashboard,
				});
				if (deploymentId) this.patch(row.id, { forgeDeploymentId: deploymentId });
			}
		} catch (error) {
			console.warn(`[previews] report for ${project.slug}#${row.number} skipped: ${(error as Error).message}`);
		}
	}
}

function statusFor(state: PullRequestPreviewState): { state: 'pending' | 'running' | 'success' | 'failure'; description: (row: PreviewRow) => string } | null {
	switch (state) {
		case 'queued':
			return { state: 'pending', description: () => 'Preview waiting for a build node' };
		case 'building':
			return { state: 'running', description: () => 'Building the preview' };
		case 'ready':
			return { state: 'success', description: () => 'Preview ready' };
		case 'failed':
			return { state: 'failure', description: (row) => `Preview failed${row.message ? `: ${row.message.split('\n')[0]}` : ''}` };
		case 'skipped':
			return { state: 'success', description: (row) => row.message ?? 'Preview skipped' };
		default:
			// Refused and closed previews set no status: a refusal is not a failing check.
			return null;
	}
}

const STATE_LABEL: Record<PullRequestPreviewState, string> = {
	queued: '⏳ Queued',
	building: '🔨 Building',
	ready: '✅ Ready',
	failed: '❌ Failed',
	skipped: '⏭️ Skipped',
	refused: '🚫 Not previewed',
	closed: '🧹 Removed',
};

/** The comment body. The marker line lets a human (or a re-install) recognise Yoal's comment. */
export function previewComment(view: PullRequestPreviewView, dashboardUrl: string): string {
	const rows: Array<[string, string]> = [
		['Status', STATE_LABEL[view.state]],
		['Preview', view.previewUrl ? `[${view.previewUrl.replace(/^https?:\/\//, '')}](${view.previewUrl})` : '—'],
		['Commit', `\`${view.headSha.slice(0, 7)}\``],
	];
	if (view.databases.length) rows.push(['Branch databases', view.databases.map((name) => `\`${name}\``).join(', ')]);
	const lines = [
		`<!-- yoal-preview:${view.projectSlug} -->`,
		`**Yoal preview** · \`${view.projectSlug}\``,
		'',
		'| | |',
		'|---|---|',
		...rows.map(([key, value]) => `| ${key} | ${value} |`),
	];
	if (view.message) lines.push('', view.message);
	lines.push('', `<sub>Updated ${view.updatedAt}. [Open in Yoal](${dashboardUrl})</sub>`);
	return lines.join('\n');
}
