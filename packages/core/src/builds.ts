import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { builds, deployments, gitSources, nodes, projects, releases, settings } from '@yoal/db';
import {
	buildCreateSchema,
	classifyBuildTrust,
	paginate,
	contentUrl,
	gitSourceSchema,
	type BuildCacheClearResult,
	type BuildCreate,
	type BuildJob,
	type BuildReport,
	type BuildStatus,
	type BuildView,
	type GitSourceInput,
	type GitSourceView,
	type Principal,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, SupersededError, ValidationError } from './errors.ts';
import { pageCursor } from './pagination.ts';
import { entriesFromZip } from './artifact.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { decrypt, encrypt, newId } from './util.ts';
import type { ProjectRow } from './projects.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import type { GithubPushEvent } from './github-app.ts';
import {
	normaliseForgeEvent,
	pushedBranch,
	verifyDelivery,
	webhookEventName,
	webhookSource,
	type ForgePushEvent,
	type HeaderReader,
} from './forges/events.ts';
import type { RepositoryIdentity } from './forges/router.ts';

export type GitSourceRow = typeof gitSources.$inferSelect;
export type BuildRow = typeof builds.$inferSelect;

const ACTIVE: BuildStatus[] = ['queued', 'building'];
/** A Builder that dies mid-build leaves a claim behind; after this it is safe to retry. */
export const CLAIM_TTL_MS = 15 * 60 * 1000;
const LOG_LIMIT = 2_000_000;
const LOG_TAIL = 8_000;

/**
 * Git builds (D2, D3). The control plane never executes a build command: it queues a job and a
 * Builder on a node marked `can_build` claims it with that node's token. The Builder uploads the
 * artifact, and the control plane finalizes it through the normal release/deployment pipeline.
 */
export class BuildService {
	constructor(private readonly ctx: CoreContext) {}

	gitSource(principal: Principal, project: ProjectRow): GitSourceView | null {
		this.ctx.iam.require(principal, 'build:read', { type: 'project', id: project.id });
		const row = this.ctx.db.select().from(gitSources).where(eq(gitSources.projectId, project.id)).get();
		return row ? this.gitView(project, row) : null;
	}

	upsertGitSource(principal: Principal, project: ProjectRow, input: GitSourceInput): GitSourceView {
		this.ctx.iam.require(principal, 'build:create', { type: 'project', id: project.id });
		const parsed = gitSourceSchema.parse(input);
		const existing = this.ctx.db.select().from(gitSources).where(eq(gitSources.projectId, project.id)).get();
		const now = this.ctx.now();
		let secret = existing?.webhookSecret ?? null;
		if (parsed.webhookSecret) {
			const encrypted = encrypt(this.ctx.config.masterKey, new TextEncoder().encode(parsed.webhookSecret));
			secret = `${encrypted.nonce}:${encrypted.ciphertext}`;
		}
		const values = {
			orgId: project.orgId,
			projectId: project.id,
			repoUrl: parsed.repoUrl,
			branch: parsed.branch,
			rootDir: parsed.rootDir,
			buildCommand: parsed.buildCommand,
			outputDir: parsed.outputDir,
			webhookSecret: secret,
			enabled: parsed.enabled,
			updatedAt: now,
		};
		if (existing) this.ctx.db.update(gitSources).set(values).where(eq(gitSources.id, existing.id)).run();
		else
			this.ctx.db
				.insert(gitSources)
				.values({ ...values, id: newId('git_'), createdBy: principal.userId, createdAt: now })
				.run();
		this.ctx.audit.record({
			principal,
			action: 'build.git_source',
			resource: 'build',
			resourceId: project.id,
			args: { project: project.slug, repoUrl: parsed.repoUrl, branch: parsed.branch },
			result: 'ok',
		});
		const row = this.ctx.db.select().from(gitSources).where(eq(gitSources.projectId, project.id)).get();
		if (!row) throw new CoreError('error', 'Git source was not saved.');
		// D174: a repository on a connected forge gets Yoal's webhook, so pushes need no setup.
		if (row.enabled) this.ctx.git.ensureWebhook(row.orgId, row.repoUrl);
		return this.gitView(project, row);
	}

	removeGitSource(principal: Principal, project: ProjectRow): void {
		this.ctx.iam.require(principal, 'build:create', { type: 'project', id: project.id });
		this.ctx.db.delete(gitSources).where(eq(gitSources.projectId, project.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'build.git_source_remove',
			resource: 'build',
			resourceId: project.id,
			args: { project: project.slug },
			result: 'ok',
		});
	}

	/**
	 * Invalidate this project's persistent package-manager caches on every Builder node (D504).
	 * Bumps a monotonic epoch sent on subsequent `BuildJob` claims; Builders remove cached
	 * directories from earlier epochs before running the next build.
	 */
	clearCache(principal: Principal, project: ProjectRow): BuildCacheClearResult {
		this.ctx.iam.require(principal, 'build:create', { type: 'project', id: project.id });
		const current = this.readCacheState(project.id);
		const now = this.ctx.now();
		const nextEpoch = current.epoch + 1;
		const value = JSON.stringify({ epoch: nextEpoch, clearedAt: now });
		this.ctx.db
			.insert(settings)
			.values({ key: this.cacheEpochKey(project.id), value, updatedAt: now })
			.onConflictDoUpdate({
				target: settings.key,
				set: { value, updatedAt: now },
			})
			.run();
		this.ctx.audit.record({
			principal,
			action: 'build.cache_clear',
			resource: 'build',
			resourceId: project.id,
			args: { project: project.slug, cacheEpoch: nextEpoch },
			result: 'ok',
		});
		return {
			projectId: project.id,
			projectSlug: project.slug,
			cacheEpoch: nextEpoch,
			clearedAt: new Date(now).toISOString(),
		};
	}

	enqueue(principal: Principal, project: ProjectRow, input: BuildCreate): BuildView {
		this.ctx.iam.require(principal, 'build:create', { type: 'project', id: project.id });
		const parsed = buildCreateSchema.parse(input);
		const source = this.requireGitSource(project);
		if (!source.enabled) throw new ConflictError('Git builds are disabled for this project.');
		this.ctx.quota.assertCanCreateBuild(project.orgId, project.id);
		const now = this.ctx.now();
		const row: BuildRow = {
			id: newId('bld_'),
			orgId: project.orgId,
			projectId: project.id,
			gitSourceId: source.id,
			status: 'queued',
			ref: parsed.ref ?? source.branch,
			commitSha: null,
			commitMessage: parsed.message?.slice(0, 2000) ?? null,
			releaseId: null,
			deploymentId: null,
			nodeId: null,
			promote: parsed.promote,
			logTail: null,
			log: null,
			error: null,
			createdBy: principal.userId,
			createdAt: now,
			claimedAt: null,
			startedAt: null,
			finishedAt: null,
			previewId: null,
		};
		this.ctx.db.insert(builds).values(row).run();
		this.mirror(row.id);
		void this.reportGit(project, source, row);
		this.ctx.audit.record({
			principal,
			action: 'build.create',
			resource: 'build',
			resourceId: row.id,
			args: { project: project.slug, ref: row.ref, promote: row.promote },
			result: 'ok',
		});
		return this.view(project, row);
	}

	/**
	 * Return abandoned claims to the queue. A Builder crash (or a host reboot) would otherwise
	 * leave a build `building` forever. The log keeps a breadcrumb so the retry is explainable.
	 */
	recoverStaleClaims(now = this.ctx.now()): number {
		const stale = this.ctx.db
			.select()
			.from(builds)
			.where(and(eq(builds.status, 'building'), lt(builds.claimedAt, now - CLAIM_TTL_MS)))
			.all();
		for (const row of stale)
			this.requeue(row, `[builder] claim expired after ${Math.round(CLAIM_TTL_MS / 60_000)}m; requeued`);
		return stale.length;
	}

	/**
	 * Return every build a node holds to the queue, without waiting for the claim TTL. Used when
	 * the node is removed: its Builder can no longer report, so another Builder should take over.
	 */
	releaseNodeClaims(nodeId: string): number {
		const held = this.ctx.db
			.select()
			.from(builds)
			.where(and(eq(builds.status, 'building'), eq(builds.nodeId, nodeId)))
			.all();
		for (const row of held) this.requeue(row, '[builder] the claiming node was removed; requeued');
		return held.length;
	}

	private requeue(row: BuildRow, message: string): void {
		const log = this.appendText(row, `${message}\n`);
		this.ctx.logs.appendSystem({
			orgId: row.orgId,
			projectId: row.projectId,
			buildId: row.id,
			level: 'warn',
			message,
		});
		this.ctx.db
			.update(builds)
			.set({
				status: 'queued',
				nodeId: null,
				claimedAt: null,
				startedAt: null,
				finishedAt: null,
				...log,
			})
			.where(and(eq(builds.id, row.id), eq(builds.status, 'building')))
			.run();
		this.mirror(row.id);
	}

	/**
	 * Claim the oldest queued job. Only a node marked `can_build` may call this, and a node runs at
	 * most one build at a time: a second poll while a claim is live returns null. The select and
	 * conditional update happen in one synchronous transaction, so two pollers cannot claim the
	 * same row.
	 */
	async claim(nodeId: string): Promise<BuildJob | null> {
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node || !node.canBuild) throw new CoreError('forbidden', 'This node is not a Builder.', 403);
		this.recoverStaleClaims();
		const now = this.ctx.now();
		const row = this.ctx.db.transaction((tx) => {
			const busy = tx
				.select({ id: builds.id })
				.from(builds)
				.where(and(eq(builds.nodeId, nodeId), eq(builds.status, 'building')))
				.get();
			if (busy) return null;
			const candidate = tx
				.select()
				.from(builds)
				.where(eq(builds.status, 'queued'))
				.orderBy(asc(builds.createdAt), asc(builds.id))
				.get();
			if (!candidate) return null;
			// Raw run so the conditional update can prove it won the row (Drizzle's bun-sqlite
			// `update().run()` does not surface `changes`).
			const updated = this.ctx.sqlite.run(
				"UPDATE builds SET status = 'building', node_id = ?, claimed_at = ?, started_at = ?, finished_at = NULL WHERE id = ? AND status = 'queued'",
				[nodeId, now, now, candidate.id],
			);
			return updated.changes === 1 ? candidate : null;
		});
		if (!row) return null;
		this.mirror(row.id);
		if (row.previewId) void this.ctx.previews.onBuildUpdate({ ...row, status: 'building', nodeId, claimedAt: now, startedAt: now });

		const source = this.ctx.db.select().from(gitSources).where(eq(gitSources.id, row.gitSourceId)).get();
		if (!source) {
			this.ctx.db
				.update(builds)
				.set({ status: 'failed', error: 'Git source was removed before the build started.', finishedAt: now })
				.where(eq(builds.id, row.id))
				.run();
			this.mirror(row.id);
			return null;
		}
		const objectKey = `builds/${row.id}.zip`;
		let uploadUrl: string;
		try {
			uploadUrl = await this.ctx.objectStore.presignPut(objectKey, 60 * 60);
		} catch (error) {
			// Never leave the row claimed when no Builder received a job.
			this.ctx.db
				.update(builds)
				.set({ status: 'queued', nodeId: null, claimedAt: null, startedAt: null })
				.where(eq(builds.id, row.id))
				.run();
			this.mirror(row.id);
			throw error;
		}
		// D164/D175: a repository covered by the org's GitHub App is cloned with a one-hour, read-only
		// token for that repository alone, one on a connected forge with a deploy or clone token for
		// its host; otherwise the Builder uses its own git credentials.
		const access = await this.ctx.git.cloneAuth(source.orgId, source.repoUrl);
		const cache = this.readCacheState(row.projectId);
		return {
			buildId: row.id,
			projectId: row.projectId,
			repoUrl: source.repoUrl,
			ref: row.ref,
			commitSha: row.commitSha,
			rootDir: source.rootDir,
			buildCommand: source.buildCommand,
			outputDir: source.outputDir,
			uploadUrl,
			auth: access ? { username: access.username, password: access.token, host: access.host } : null,
			trust: classifyBuildTrust(row.ref, source.branch),
			cacheEpoch: cache.epoch,
			...this.functionBuildEnv(row.orgId, row.projectId),
		};
	}

	/**
	 * A function project's build binds its own secrets by name, as `yoal deploy` does (D393): the
	 * Builder hands the names to `yoal functions bundle` as `YOAL_PROJECT_SECRETS`. Never values.
	 */
	private functionBuildEnv(orgId: string, projectId: string): { env?: Record<string, string> } {
		const project = this.ctx.db.select().from(projects).where(eq(projects.id, projectId)).get();
		if (!project || effectiveRuntime(project) !== 'function') return {};
		const names = this.ctx.sqlite
			.query<{ name: string }, [string, string]>('SELECT DISTINCT name FROM secrets WHERE org_id = ? AND project_id = ? ORDER BY name')
			.all(orgId, projectId)
			.map((row) => row.name)
			.filter((name) => /^[A-Z][A-Z0-9_]*$/.test(name));
		return names.length ? { env: { YOAL_PROJECT_SECRETS: names.join(',') } } : {};
	}

	/** Builder progress/completion. `succeeded` finalizes the uploaded artifact into a deployment. */
	async report(nodeId: string, buildId: string, input: BuildReport): Promise<BuildView> {
		const row = this.ctx.db.select().from(builds).where(eq(builds.id, buildId)).get();
		if (!row) throw new NotFoundError('Build');
		if (row.nodeId !== nodeId) throw new CoreError('forbidden', 'This build was claimed by another node.', 403);
		if (row.status !== 'building') throw new ConflictError(`Build is already ${row.status}.`);
		if (input.status === 'queued') throw new ValidationError('A Builder cannot return a build to the queue.');
		const project = this.ctx.db.select().from(projects).where(eq(projects.id, row.projectId)).get();
		if (!project || project.deletedAt) {
			// The project was deleted mid-build: never deploy into it, and leave nothing claimed.
			this.ctx.db
				.update(builds)
				.set({ status: 'cancelled', error: 'Project was deleted.', finishedAt: this.ctx.now() })
				.where(eq(builds.id, row.id))
				.run();
			void this.cleanupObject(`builds/${row.id}.zip`);
			throw new NotFoundError('Project');
		}
		const now = this.ctx.now();
		const system = buildSystemPrincipal('system:build-claim', row.orgId, {
			actingFor: { kind: 'user', id: row.createdBy },
		});
		const objectKey = `builds/${row.id}.zip`;
		const patch: Partial<BuildRow> = {
			status: input.status,
			commitSha: input.commitSha ?? row.commitSha,
			commitMessage: input.commitMessage ?? row.commitMessage,
			error: input.error ?? null,
			finishedAt: input.status === 'building' ? null : now,
		};

		// A preview build (D400) deploys into its preview: the `pr-<n>` environment, or the preview
		// app (a project of its own). A preview closed while it built takes nothing.
		const previewTarget = row.previewId ? this.ctx.previews.buildTarget(row.previewId) : null;
		const newer = input.status === 'succeeded' && !row.previewId ? this.newerLandedBuild(project as ProjectRow, row) : null;
		if (input.status === 'succeeded' && row.previewId && !previewTarget) {
			patch.status = 'cancelled';
			patch.error = 'The pull request was closed before the build finished.';
			await this.cleanupObject(objectKey);
		} else if (newer) {
			// Latest wins: builds finish in any order, and an app runs only its latest version.
			patch.status = 'cancelled';
			patch.error = `Superseded: a newer build (${newer.ref}${newer.commitSha ? ` ${newer.commitSha.slice(0, 7)}` : ''}) already deployed.`;
			await this.cleanupObject(objectKey);
		} else if (input.status === 'succeeded') {
			try {
				const zip = await this.ctx.objectStore.get(objectKey);
				const entries = entriesFromZip(zip);
				const deployment = await this.ctx.deployments.deployEntries(system, project, entries, {
					promote: row.promote,
					precompress: true,
					message: row.commitMessage ?? `Git build ${row.ref}`,
					...(previewTarget?.environment ? { environment: previewTarget.environment } : {}),
				});
				// `deployment.releaseId` points at the release row; keep both ids on the build.
				const deploymentRow = this.ctx.db.select().from(deployments).where(eq(deployments.id, deployment.id)).get();
				if (!deploymentRow) throw new CoreError('error', 'Deployment disappeared during finalize.', 500);
				patch.releaseId = deploymentRow.releaseId;
				patch.deploymentId = deploymentRow.id;
				patch.error = null;
				this.ctx.audit.record({
					principal: system,
					action: 'build.succeeded',
					resource: 'build',
					resourceId: row.id,
					args: {
						project: project.slug,
						ref: row.ref,
						deploymentId: deploymentRow.id,
						releaseSha256: deployment.release.sha256,
					},
					result: 'ok',
				});
			} catch (error) {
				// A malformed archive or a rejected release is a failed build, not a server error:
				// record it on the row so the dashboard can explain what happened. A deploy that a
				// newer one overtook is cancelled, not failed: nothing is wrong with it.
				patch.status = error instanceof SupersededError ? 'cancelled' : 'failed';
				patch.error = this.errorText(error);
				patch.finishedAt = now;
				this.ctx.audit.record({
					principal: system,
					action: 'build.failed',
					resource: 'build',
					resourceId: row.id,
					args: { project: project.slug, ref: row.ref },
					result: 'error',
					error: patch.error,
				});
			}
			await this.cleanupObject(objectKey);
		} else if (input.status === 'failed' || input.status === 'cancelled') {
			if (!patch.error && input.status === 'cancelled') patch.error = 'Build was cancelled.';
			this.ctx.audit.record({
				principal: system,
				action: `build.${input.status}`,
				resource: 'build',
				resourceId: row.id,
				args: { project: project.slug, ref: row.ref, nodeId },
				result: input.status === 'failed' ? 'error' : 'ok',
				error: patch.error ?? undefined,
			});
			await this.cleanupObject(objectKey);
		}

		this.ctx.db.update(builds).set(patch).where(eq(builds.id, buildId)).run();
		this.mirror(buildId);
		const source = this.ctx.db.select().from(gitSources).where(eq(gitSources.id, row.gitSourceId)).get();
		if (row.previewId) void this.ctx.previews.onBuildUpdate({ ...row, ...patch } as BuildRow);
		else if (source) void this.reportGit(project, source, { ...row, ...patch } as BuildRow);
		if (patch.status === 'failed')
			this.ctx.events.emitDeployment(row.orgId, row.projectId, 'failed', {
				project: project.slug,
				buildId: row.id,
				ref: row.ref,
				commitSha: patch.commitSha ?? null,
				error: patch.error ?? null,
			});
		this.ctx.logs.appendSystem({
			orgId: row.orgId,
			projectId: row.projectId,
			buildId,
			nodeId,
			level: patch.status === 'succeeded' ? 'info' : 'error',
			message:
				patch.status === 'succeeded'
					? `Build succeeded${patch.deploymentId ? `; deployment ${patch.deploymentId}` : ''}.`
					: `Build ${patch.status}: ${patch.error ?? 'no detail'}`,
		});
		this.ctx.projects.bump(row.orgId);
		return this.view(project, { ...row, ...patch } as BuildRow);
	}

	/**
	 * A newer build of the same app that has already deployed, if any. An app with a workload runs
	 * one version, so a build queued earlier that finishes later must not replace it. Static sites
	 * keep every build as its own deployment and are not affected.
	 */
	private newerLandedBuild(project: ProjectRow, row: BuildRow): BuildRow | null {
		if (effectiveRuntime(project) === 'static') return null;
		return (
			this.ctx.db
				.select()
				.from(builds)
				.where(
					and(
						eq(builds.projectId, row.projectId),
						isNull(builds.previewId),
						eq(builds.status, 'succeeded'),
						isNotNull(builds.deploymentId),
						or(gt(builds.createdAt, row.createdAt), and(eq(builds.createdAt, row.createdAt), gt(builds.id, row.id))),
					),
				)
				.orderBy(desc(builds.createdAt), desc(builds.id))
				.get() ?? null
		);
	}

	/**
	 * Append a chunk of Builder output. The ordered log drain keeps the full stream for SSE and
	 * the row keeps a bounded copy for the REST/CLI compatibility path.
	 */
	appendLog(nodeId: string, buildId: string, text: string): boolean {
		return this.ctx.logs.appendBuildText(nodeId, buildId, text);
	}

	/** Cancel every queued or running build of a project being deleted. Returns the count. */
	cancelForProject(projectId: string): number {
		const active = this.ctx.db
			.select({ id: builds.id })
			.from(builds)
			.where(and(eq(builds.projectId, projectId), inArray(builds.status, ACTIVE)))
			.all();
		if (!active.length) return 0;
		this.ctx.db
			.update(builds)
			.set({ status: 'cancelled', error: 'Project was deleted.', finishedAt: this.ctx.now() })
			.where(and(eq(builds.projectId, projectId), inArray(builds.status, ACTIVE)))
			.run();
		for (const { id } of active) {
			this.mirror(id);
			void this.cleanupObject(`builds/${id}.zip`);
		}
		return active.length;
	}

	cancel(principal: Principal, project: ProjectRow, buildId: string): BuildView {
		const row = this.ctx.db.select().from(builds).where(and(eq(builds.id, buildId), eq(builds.projectId, project.id))).get();
		if (!row) throw new NotFoundError('Build');
		this.ctx.iam.require(principal, 'build:cancel', { type: 'build', id: row.id, projectId: project.id });
		if (!ACTIVE.includes(row.status as BuildStatus)) throw new ConflictError(`Build is already ${row.status}.`);
		const now = this.ctx.now();
		const status = 'cancelled' as const;
		this.ctx.db
			.update(builds)
			.set({ status, error: 'Build was cancelled.', finishedAt: now })
			.where(and(eq(builds.id, buildId), eq(builds.status, row.status)))
			.run();
		this.mirror(buildId);
		this.ctx.logs.appendSystem({
			orgId: row.orgId,
			projectId: row.projectId,
			buildId,
			nodeId: row.nodeId,
			level: 'warn',
			message: 'Build was cancelled by an operator.',
		});
		void this.cleanupObject(`builds/${row.id}.zip`);
		const source = this.ctx.db.select().from(gitSources).where(eq(gitSources.id, row.gitSourceId)).get();
		if (source) void this.reportGit(project, source, { ...row, status, finishedAt: now });
		this.ctx.audit.record({
			principal,
			action: 'build.cancel',
			resource: 'build',
			resourceId: buildId,
			args: { project: project.slug, ref: row.ref },
			result: 'ok',
		});
		this.ctx.projects.bump(row.orgId);
		return this.view(project, { ...row, status, error: 'Build was cancelled.', finishedAt: now });
	}

	/**
	 * Mirror a build into the notification centre (docs/NOTIFICATIONS.md §2.5): a job the person who
	 * started it follows, and a failure every member who can read builds hears about
	 * (`deployment.failed`). Never throws; the build's own row stays the source of truth.
	 */
	mirror(buildId: string): void {
		const activities = this.ctx.inbox?.activities;
		if (!activities) return;
		const row = this.ctx.db.select().from(builds).where(eq(builds.id, buildId)).get();
		if (!row) return;
		const project = this.ctx.db.select({ slug: projects.slug, name: projects.name }).from(projects).where(eq(projects.id, row.projectId)).get();
		const label = project?.slug ?? row.projectId;
		const status =
			row.status === 'queued' ? 'queued' : row.status === 'building' ? 'running' : row.status === 'succeeded' ? 'succeeded' : row.status === 'cancelled' ? 'cancelled' : 'failed';
		const commit = row.commitSha ? ` @ ${row.commitSha.slice(0, 7)}` : '';
		activities.track({
			source: 'build',
			sourceId: row.id,
			kind: 'build',
			title: `Build ${label} (${row.ref}${commit})`,
			orgId: row.orgId,
			visibility: 'org',
			status,
			message:
				row.status === 'queued'
					? 'Waiting for a Builder node…'
					: row.status === 'building'
						? 'Building'
						: row.status === 'succeeded'
							? row.deploymentId
								? `Deployed${row.promote ? ' and promoted' : ''}.`
								: 'Built.'
							: null,
			subject: { kind: 'project', id: row.projectId, label },
			actor: { type: 'user', id: row.createdBy },
			href: `/projects/${encodeURIComponent(label)}/deployments`,
			cancellable: row.status === 'queued' || row.status === 'building',
			error: row.status === 'failed' ? row.error : null,
			broadcast: { failure: 'deployment.failed', permission: 'build:read' },
		});
	}

	registerActivitySource(): void {
		this.ctx.inbox?.activities.registerSource('build', {
			cancel: (principal, id) => {
				const row = this.ctx.db.select().from(builds).where(eq(builds.id, id)).get();
				const project = row ? this.ctx.db.select().from(projects).where(eq(projects.id, row.projectId)).get() : null;
				if (!row || !project) throw new NotFoundError('Build');
				this.cancel(principal, project as ProjectRow, id);
			},
			refresh: (id) => this.mirror(id),
		});
	}

	list(principal: Principal, project: ProjectRow, options: { limit?: number; full?: boolean } = {}): BuildView[] {
		return this.page(principal, project, options).builds;
	}

	/** Newest first, one page at a time; the cursor is the last row's `(createdAt, id)` (D341). */
	page(
		principal: Principal,
		project: ProjectRow,
		options: { limit?: number; full?: boolean; cursor?: string | null } = {},
	): { builds: BuildView[]; nextCursor: string | null } {
		this.ctx.iam.require(principal, 'build:read', { type: 'project', id: project.id });
		const limit = Math.max(1, Math.min(Math.floor(Number(options.limit ?? 50)) || 50, 200));
		const after = pageCursor('builds', options.cursor, 2);
		const rows = this.ctx.db
			.select({
				id: builds.id,
				status: builds.status,
				ref: builds.ref,
				commitSha: builds.commitSha,
				commitMessage: builds.commitMessage,
				deploymentId: builds.deploymentId,
				error: builds.error,
				logTail: builds.logTail,
				...(options.full ? { log: builds.log } : {}),
				createdAt: builds.createdAt,
				startedAt: builds.startedAt,
				finishedAt: builds.finishedAt,
				releaseSha256: releases.sha256,
			})
			.from(builds)
			.leftJoin(releases, eq(releases.id, builds.releaseId))
			.where(
				and(
					eq(builds.projectId, project.id),
					after
						? or(lt(builds.createdAt, Number(after[0])), and(eq(builds.createdAt, Number(after[0])), lt(builds.id, String(after[1]))))
						: undefined,
				),
			)
			.orderBy(desc(builds.createdAt), desc(builds.id))
			.limit(limit + 1)
			.all();
		const page = paginate(rows, limit, 'builds', (row) => [row.createdAt, row.id]);
		return {
			builds: page.items.map((row) =>
				this.buildView(
					project,
					{
						id: row.id,
						status: row.status,
						ref: row.ref,
						commitSha: row.commitSha,
						commitMessage: row.commitMessage,
						deploymentId: row.deploymentId,
						error: row.error,
						logTail: row.logTail,
						log: 'log' in row ? (row.log ?? null) : null,
						createdAt: row.createdAt,
						startedAt: row.startedAt,
						finishedAt: row.finishedAt,
					},
					row.releaseSha256 ?? null,
					options.full,
				),
			),
			nextCursor: page.nextCursor,
		};
	}

	/**
	 * Batched latest builds across many projects in one org. Applies the exact same per-project
	 * `build:read` IAM check as calling `list()` per project; `readable` is true when `projectIds`
	 * is empty or at least one non-deleted org project is readable by `principal`.
	 */
	listForProjects(
		principal: Principal,
		projectIds: readonly string[],
		options: { perProject?: number; limit?: number; full?: boolean } = {},
	): { builds: BuildView[]; readable: boolean } {
		const uniqueIds = [...new Set(projectIds)];
		if (uniqueIds.length === 0) return { builds: [], readable: true };
		const perProject = Math.max(1, Math.min(options.perProject ?? 50, 200));
		const limit = options.limit !== undefined ? Math.max(1, options.limit) : null;
		const full = Boolean(options.full);

		const projectRows: Array<{ id: string; slug: string }> = [];
		for (let i = 0; i < uniqueIds.length; i += 400) {
			const chunk = uniqueIds.slice(i, i + 400);
			projectRows.push(
				...this.ctx.db
					.select({ id: projects.id, slug: projects.slug })
					.from(projects)
					.where(and(eq(projects.orgId, principal.orgId), isNull(projects.deletedAt), inArray(projects.id, chunk)))
					.all(),
			);
		}
		const allowedProjects = this.ctx.iam.filterAllowed(principal, 'build:read', projectRows, (project) => ({
			type: 'project',
			id: project.id,
		}));
		if (allowedProjects.length === 0) return { builds: [], readable: false };

		const projectById = new Map(allowedProjects.map((project) => [project.id, project]));
		const allowedIds = allowedProjects.map((project) => project.id);

		interface JoinedBuildRow {
			id: string;
			project_id: string;
			status: BuildStatus;
			ref: string;
			commit_sha: string | null;
			commit_message: string | null;
			deployment_id: string | null;
			error: string | null;
			log_tail: string | null;
			log: string | null;
			created_at: number;
			started_at: number | null;
			finished_at: number | null;
			rel_sha256: string | null;
		}

		const collected: Array<{ createdAt: number; view: BuildView }> = [];
		const singleChunk = allowedIds.length <= 400;
		const logSelect = full ? 'log' : 'NULL AS log';
		for (let i = 0; i < allowedIds.length; i += 400) {
			const chunk = allowedIds.slice(i, i + 400);
			const placeholders = chunk.map(() => '?').join(', ');
			const limitClause = singleChunk && limit !== null ? ' LIMIT ?' : '';
			const sqlText = `
				WITH ranked AS (
					SELECT id, project_id, status, ref, commit_sha, commit_message, release_id,
					       deployment_id, error, log_tail, ${logSelect}, created_at, started_at, finished_at,
					       ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC) AS _rn
					FROM builds
					WHERE project_id IN (${placeholders})
				)
				SELECT b.id, b.project_id, b.status, b.ref, b.commit_sha, b.commit_message,
				       b.deployment_id, b.error, b.log_tail, b.log, b.created_at, b.started_at, b.finished_at,
				       r.sha256 AS rel_sha256
				FROM ranked b
				LEFT JOIN releases r ON r.id = b.release_id
				WHERE b._rn <= ?
				ORDER BY b.created_at DESC${limitClause}
			`;
			const params: Array<string | number> = [...chunk, perProject];
			if (singleChunk && limit !== null) params.push(limit);
			const rows = this.ctx.sqlite.query<JoinedBuildRow, Array<string | number>>(sqlText).all(...params);
			for (const row of rows) {
				const project = projectById.get(row.project_id);
				if (!project) continue;
				collected.push({
					createdAt: row.created_at,
					view: this.buildView(
						project,
						{
							id: row.id,
							status: row.status,
							ref: row.ref,
							commitSha: row.commit_sha,
							commitMessage: row.commit_message,
							deploymentId: row.deployment_id,
							error: row.error,
							logTail: row.log_tail,
							log: row.log,
							createdAt: row.created_at,
							startedAt: row.started_at,
							finishedAt: row.finished_at,
						},
						row.rel_sha256,
						full,
					),
				});
			}
		}
		if (!singleChunk) collected.sort((a, b) => b.createdAt - a.createdAt);
		const sliced = limit !== null && !singleChunk ? collected.slice(0, limit) : collected;
		return { builds: sliced.map((entry) => entry.view), readable: true };
	}

	get(principal: Principal, project: ProjectRow, buildId: string): BuildView {
		const row = this.ctx.db.select().from(builds).where(and(eq(builds.id, buildId), eq(builds.projectId, project.id))).get();
		if (!row) throw new NotFoundError('Build');
		this.ctx.iam.require(principal, 'build:read', { type: 'build', id: row.id, projectId: project.id });
		return this.view(project, row, true);
	}

	/**
	 * A delivery to the project's own webhook (`/api/webhooks/git/<project>`). GitHub, Gitea and
	 * Forgejo sign it with the stored secret; GitLab sends it in `X-Gitlab-Token` (D174). Returns null
	 * when the push is for another branch, the source is disabled, or Yoal's GitHub App or a
	 * Yoal-created forge hook already delivers this repository's pushes (D165): one push must
	 * never queue two builds.
	 */
	async handleWebhook(project: ProjectRow, rawBody: string, headers: HeaderReader): Promise<BuildView | null> {
		const source = this.ctx.db.select().from(gitSources).where(eq(gitSources.projectId, project.id)).get();
		const from = webhookSource(headers) ?? 'github';
		const eventName = webhookEventName(from, headers);
		if (from !== 'gitlab' && eventName !== 'push') return null;
		if (!source || !source.enabled) return null;
		this.verifySignature(source, from, rawBody, headers);
		let payload: unknown;
		try {
			payload = JSON.parse(rawBody);
		} catch {
			throw new ValidationError('Webhook payload is not valid JSON.');
		}
		const event = normaliseForgeEvent(from, eventName, payload);
		if (event.kind !== 'push') return null;
		if (await this.ctx.git.deliversFor(project.orgId, source.repoUrl, event.fullName)) return null;
		return this.queuePush(project, source, event, 'build.webhook');
	}

	/** `handleWebhook` with GitHub's two headers (kept for callers and tests that pass them). */
	async handleGithubWebhook(project: ProjectRow, rawBody: string, signature: string | null, event: string | null): Promise<BuildView | null> {
		return this.handleWebhook(project, rawBody, headerReader({ 'x-hub-signature-256': signature, 'x-github-event': event ?? 'push' }));
	}

	/** A push delivered through Yoal's GitHub App (D165). Returns the build ids. */
	async handleAppPush(orgId: string, fullName: string, payload: GithubPushEvent): Promise<string[]> {
		const event = normaliseForgeEvent('github', 'push', payload);
		if (event.kind !== 'push') return [];
		return this.handlePush(orgId, this.ctx.git.githubIdentity(fullName), event);
	}

	/**
	 * A push delivered by a Yoal-managed hook (the GitHub App, or a forge connection's hook, D174):
	 * every enabled git source in the org whose repository has `identity` and whose branch was
	 * pushed queues a build. Returns the build ids.
	 */
	async handlePush(orgId: string, identity: RepositoryIdentity, event: ForgePushEvent): Promise<string[]> {
		const candidates = this.ctx.db
			.select({ source: gitSources, project: projects })
			.from(gitSources)
			.innerJoin(projects, eq(projects.id, gitSources.projectId))
			.where(and(eq(gitSources.orgId, orgId), eq(gitSources.enabled, true)))
			.all()
			.filter(({ source, project }) => !project.deletedAt && this.ctx.git.identity(orgId, source.repoUrl) === identity);
		const queued: string[] = [];
		for (const { source, project } of candidates) {
			try {
				const build = this.queuePush(project, source, event, identity.startsWith('github:') ? 'build.github_app' : 'build.forge_hook');
				if (build) queued.push(build.id);
			} catch (error) {
				// A quota refusal for one project must not drop the push for the others.
				console.warn(`[builds] ${project.slug}: push ignored: ${(error as Error).message}`);
			}
		}
		return queued;
	}

	private queuePush(project: ProjectRow, source: GitSourceRow, event: ForgePushEvent, action: string): BuildView | null {
		const branch = pushedBranch(event);
		if (!branch || branch !== source.branch) return null;
		if (event.deleted || !event.after) return null;
		this.ctx.quota.assertCanCreateBuild(project.orgId, project.id);
		const now = this.ctx.now();
		const row: BuildRow = {
			id: newId('bld_'),
			orgId: project.orgId,
			projectId: project.id,
			gitSourceId: source.id,
			status: 'queued',
			ref: branch,
			commitSha: event.after,
			commitMessage: event.message?.slice(0, 2000) ?? null,
			releaseId: null,
			deploymentId: null,
			nodeId: null,
			promote: true,
			logTail: null,
			log: null,
			error: null,
			createdBy: source.createdBy,
			createdAt: now,
			claimedAt: null,
			startedAt: null,
			finishedAt: null,
			previewId: null,
		};
		this.ctx.db.insert(builds).values(row).run();
		this.mirror(row.id);
		void this.reportGit(project, source, row);
		this.ctx.audit.record({
			action,
			resource: 'build',
			resourceId: row.id,
			orgId: project.orgId,
			args: { project: project.slug, ref: branch, commit: event.after },
			result: 'ok',
		});
		return this.view(project, row);
	}

	/**
	 * Queue a pull request preview's build (D400): `project` is the parent (static previews deploy
	 * into its `pr-<n>` environment) or the preview app, `source` the parent's git source. Builds
	 * of the same preview still waiting in the queue are superseded. Reported by the preview, never
	 * as `yoal-build/<project>`.
	 */
	queuePreview(
		project: ProjectRow,
		source: GitSourceRow,
		input: { previewId: string; ref: string; commitSha: string; message: string | null },
	): BuildRow {
		this.ctx.quota.assertCanCreateBuild(project.orgId, project.id);
		const now = this.ctx.now();
		const superseded = this.ctx.db
			.select({ id: builds.id })
			.from(builds)
			.where(and(eq(builds.previewId, input.previewId), eq(builds.status, 'queued')))
			.all();
		for (const { id } of superseded) {
			this.ctx.db
				.update(builds)
				.set({ status: 'cancelled', error: 'Superseded by a newer push to the pull request.', finishedAt: now })
				.where(and(eq(builds.id, id), eq(builds.status, 'queued')))
				.run();
			this.mirror(id);
		}
		const row: BuildRow = {
			id: newId('bld_'),
			orgId: project.orgId,
			projectId: project.id,
			gitSourceId: source.id,
			status: 'queued',
			ref: input.ref,
			commitSha: input.commitSha,
			commitMessage: input.message?.slice(0, 2000) ?? null,
			releaseId: null,
			deploymentId: null,
			nodeId: null,
			// Moves the preview's own pointer: the `pr-<n>` environment, or the preview app's production.
			promote: true,
			logTail: null,
			log: null,
			error: null,
			createdBy: source.createdBy,
			createdAt: now,
			claimedAt: null,
			startedAt: null,
			finishedAt: null,
			previewId: input.previewId,
		};
		this.ctx.db.insert(builds).values(row).run();
		this.mirror(row.id);
		this.ctx.audit.record({
			action: 'build.preview',
			resource: 'build',
			resourceId: row.id,
			orgId: project.orgId,
			args: { project: project.slug, ref: input.ref, commit: input.commitSha, previewId: input.previewId },
			result: 'ok',
		});
		return row;
	}

	/** Cancel a preview's queued and running builds (its pull request closed). Returns how many. */
	cancelForPreview(previewId: string): number {
		const active = this.ctx.db
			.select({ id: builds.id })
			.from(builds)
			.where(and(eq(builds.previewId, previewId), inArray(builds.status, ACTIVE)))
			.all();
		const now = this.ctx.now();
		for (const { id } of active) {
			this.ctx.db
				.update(builds)
				.set({ status: 'cancelled', error: 'The pull request was closed.', finishedAt: now })
				.where(eq(builds.id, id))
				.run();
			this.mirror(id);
		}
		return active.length;
	}

	/**
	 * Commit status `yoal-build/<project>` for every state a build passes through, and a
	 * deployment when it succeeds (D164, D176): through the GitHub App or the forge connection that
	 * serves the repository. Best effort, never throws.
	 */
	private async reportGit(project: ProjectRow, source: GitSourceRow, row: BuildRow): Promise<void> {
		try {
			if (!row.commitSha) return;
			const link = this.ctx.git.link(project.orgId, source.repoUrl);
			if (link.kind === 'generic') return;
			const origin = this.ctx.config.platformOrigin.replace(/\/+$/, '');
			const buildUrl = `${origin}/projects/${encodeURIComponent(project.slug)}?tab=builds`;
			const state =
				row.status === 'succeeded'
					? 'success'
					: row.status === 'failed'
						? 'failure'
						: row.status === 'cancelled'
							? 'error'
							: row.status === 'building'
								? 'running'
								: 'pending';
			const description =
				row.status === 'queued'
					? 'Waiting for a build node'
					: row.status === 'building'
						? 'Building'
						: row.status === 'succeeded'
							? row.promote
								? 'Built and deployed'
								: 'Built; preview deployed'
							: `${row.status}${row.error ? `: ${row.error.split('\n')[0]}` : ''}`;
			await this.ctx.git.commitStatus(project.orgId, source.repoUrl, {
				sha: row.commitSha,
				state,
				context: `yoal-build/${project.slug}`,
				description,
				targetUrl: buildUrl,
			});
			if (row.status !== 'succeeded' || !row.deploymentId) return;
			const deployment = this.ctx.db.select().from(deployments).where(eq(deployments.id, row.deploymentId)).get();
			const projectView = this.ctx.projects.view(project);
			const environmentUrl = row.promote
				? projectView.productionUrl
				: deployment?.previewHost
					? contentUrl(this.ctx.config.platformOrigin, deployment.previewHost)
					: projectView.productionUrl;
			await this.ctx.git.deployment(project.orgId, source.repoUrl, {
				sha: row.commitSha,
				ref: row.ref,
				environment: row.promote ? project.slug : `${project.slug}-preview`,
				production: row.promote,
				description: `Yoal build ${row.id}`,
				environmentUrl,
				logUrl: buildUrl,
			});
		} catch (error) {
			console.warn(`[builds] git provider report for ${row.id} skipped: ${(error as Error).message}`);
		}
	}

	private verifySignature(source: GitSourceRow, from: ReturnType<typeof webhookSource> & string, rawBody: string, headers: HeaderReader): void {
		// An unsigned public webhook would let anyone trigger builds (and spend build minutes).
		if (!source.webhookSecret)
			throw new CoreError('unauthorized', 'This project has no webhook secret. Set one before using webhooks.', 401);
		if (!headers.get('x-hub-signature-256') && !headers.get('x-gitea-signature') && !headers.get('x-forgejo-signature') && !headers.get('x-gitlab-token'))
			throw new CoreError('unauthorized', 'Missing webhook signature (X-Hub-Signature-256, X-Gitea-Signature or X-Gitlab-Token).', 401);
		const [nonce, ciphertext] = source.webhookSecret.split(':');
		if (!nonce || !ciphertext) throw new CoreError('error', 'Stored webhook secret is corrupt.', 500);
		const secret = new TextDecoder().decode(decrypt(this.ctx.config.masterKey, ciphertext, nonce));
		if (!verifyDelivery(from, secret, rawBody, headers)) throw new CoreError('unauthorized', 'Invalid webhook signature.', 401);
	}

	private requireGitSource(project: ProjectRow): GitSourceRow {
		const row = this.ctx.db.select().from(gitSources).where(eq(gitSources.projectId, project.id)).get();
		if (!row) throw new NotFoundError('Git source');
		return row;
	}

	private appendText(row: BuildRow, text: string): { log: string; logTail: string } {
		const log = `${row.log ?? ''}${text}`.slice(-LOG_LIMIT);
		return { log, logTail: log.slice(-LOG_TAIL) };
	}

	private async cleanupObject(key: string): Promise<void> {
		try {
			await this.ctx.objectStore.delete(key);
		} catch {
			/* best effort: a stale upload is harmless and the presigned URL expires */
		}
	}

	private errorText(error: unknown): string {
		return (error instanceof Error ? error.message : String(error)).slice(0, 4000);
	}

	private releaseSha(releaseId: string | null): string | null {
		if (!releaseId) return null;
		return this.ctx.db.select({ sha256: releases.sha256 }).from(releases).where(eq(releases.id, releaseId)).get()?.sha256 ?? null;
	}

	private cacheEpochKey(projectId: string): string {
		return `build.cacheEpoch.${projectId}`;
	}

	private readCacheState(projectId: string): { epoch: number; clearedAt: number | null } {
		const row = this.ctx.db.select().from(settings).where(eq(settings.key, this.cacheEpochKey(projectId))).get();
		if (!row) return { epoch: 0, clearedAt: null };
		try {
			const parsed = JSON.parse(row.value) as { epoch?: unknown; clearedAt?: unknown };
			const epoch = typeof parsed.epoch === 'number' && Number.isInteger(parsed.epoch) && parsed.epoch >= 0 ? parsed.epoch : 0;
			const clearedAt = typeof parsed.clearedAt === 'number' && Number.isFinite(parsed.clearedAt) ? parsed.clearedAt : null;
			return { epoch, clearedAt };
		} catch {
			return { epoch: 0, clearedAt: null };
		}
	}

	private gitView(project: ProjectRow, row: GitSourceRow): GitSourceView {
		const cache = this.readCacheState(project.id);
		return {
			id: row.id,
			projectId: project.id,
			projectSlug: project.slug,
			repoUrl: row.repoUrl,
			branch: row.branch,
			rootDir: row.rootDir,
			buildCommand: row.buildCommand,
			outputDir: row.outputDir,
			enabled: row.enabled,
			hasWebhookSecret: Boolean(row.webhookSecret),
			githubAppInstallationId: this.ctx.githubApp.repositoryLink(row.orgId, row.repoUrl).installationId,
			gitProvider: this.ctx.git.link(row.orgId, row.repoUrl),
			cacheEpoch: cache.epoch,
			cacheClearedAt: cache.clearedAt ? new Date(cache.clearedAt).toISOString() : null,
			createdAt: new Date(row.createdAt).toISOString(),
			updatedAt: new Date(row.updatedAt).toISOString(),
		};
	}

	private view(project: Pick<ProjectRow, 'id' | 'slug'>, row: BuildRow, full = false): BuildView {
		return this.buildView(project, row, this.releaseSha(row.releaseId), full);
	}

	private buildView(
		project: Pick<ProjectRow, 'id' | 'slug'>,
		row: Pick<
			BuildRow,
			| 'id'
			| 'status'
			| 'ref'
			| 'commitSha'
			| 'commitMessage'
			| 'deploymentId'
			| 'error'
			| 'logTail'
			| 'log'
			| 'createdAt'
			| 'startedAt'
			| 'finishedAt'
		>,
		releaseSha256: string | null,
		full = false,
	): BuildView {
		return {
			id: row.id,
			projectId: project.id,
			projectSlug: project.slug,
			status: row.status,
			ref: row.ref,
			commitSha: row.commitSha,
			commitMessage: row.commitMessage,
			releaseSha256,
			deploymentId: row.deploymentId,
			error: row.error,
			logTail: full ? (row.log ?? row.logTail) : row.logTail,
			createdAt: new Date(row.createdAt).toISOString(),
			startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
			finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
		};
	}
}

/** A header reader over a plain map (tests and the GitHub-only wrappers). */
export function headerReader(values: Record<string, string | null | undefined>): HeaderReader {
	const lower = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value ?? null]));
	return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}
