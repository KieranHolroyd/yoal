import {
	projectTransferSchema,
	type Principal,
	type ProjectTransferPlan,
	type ProjectTransferResult,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, ForbiddenError, NotFoundError } from './errors.ts';
import { buildPrincipal, membershipIn } from './orgs.ts';
import { newId } from './util.ts';

/**
 * Moving a project to another organisation (docs/ORGANISATIONS.md O12).
 *
 * What moves is decided by the manifest below, which `project-transfer.test.ts` checks against
 * every table the migrations create: each table with a `project_id`, `database_id`, `storage_id`
 * or `broker_id` column is classified exactly once. Sealed values are not listed per column:
 * every text value in a moved row is scanned, and each token that opens with the source org's
 * key (AES-GCM, so nothing else can) is sealed again with the target's (`resealText`). Image
 * references into the source org's registry namespace are copied and rewritten the same way.
 */

interface MovedTable {
	table: string;
	/** The column that names the moved project or resource. */
	column: string;
	/**
	 * Rewrite each row's text (sealed values, image references). Off for append-only history
	 * that holds neither, where a row-by-row pass would only cost time; their `org_id` still moves.
	 */
	scan?: boolean;
}

/** Rows that belong to the project and move with it (`project_id`), besides `projects` itself. */
export const PROJECT_MOVED_TABLES: readonly MovedTable[] = [
	{ table: 'app_error_events', column: 'project_id', scan: false },
	{ table: 'app_error_issues', column: 'project_id' },
	{ table: 'app_error_keys', column: 'project_id' },
	{ table: 'app_error_projects', column: 'project_id' },
	{ table: 'app_error_usage', column: 'project_id', scan: false },
	{ table: 'app_volume_attachments', column: 'project_id' },
	{ table: 'app_volumes', column: 'project_id' },
	{ table: 'broker_attachments', column: 'project_id' },
	{ table: 'builds', column: 'project_id' },
	{ table: 'database_attachments', column: 'project_id' },
	{ table: 'deployments', column: 'project_id' },
	{ table: 'domains', column: 'project_id' },
	{ table: 'environments', column: 'project_id' },
	{ table: 'git_sources', column: 'project_id' },
	{ table: 'job_runs', column: 'project_id' },
	{ table: 'jobs', column: 'project_id' },
	{ table: 'log_drains', column: 'project_id' },
	{ table: 'log_events', column: 'project_id', scan: false },
	{ table: 'log_ingest_daily', column: 'project_id', scan: false },
	{ table: 'log_records', column: 'project_id', scan: false },
	{ table: 'log_rules', column: 'project_id' },
	{ table: 'preview_settings', column: 'project_id' },
	{ table: 'project_quotas', column: 'project_id' },
	{ table: 'project_relocations', column: 'project_id' },
	// Closed previews are the project's history; open ones block the move (below).
	{ table: 'pull_request_previews', column: 'project_id' },
	{ table: 'release_command_runs', column: 'project_id' },
	// `secrets` keeps ciphertext and nonce in two columns; it is re-encrypted separately.
	{ table: 'secrets', column: 'project_id', scan: false },
	{ table: 'slo_objects', column: 'project_id' },
	{ table: 'slug_redirects', column: 'project_id' },
	{ table: 'storage_attachments', column: 'project_id' },
	{ table: 'upload_sessions', column: 'project_id' },
	{ table: 'workload_replicas', column: 'project_id' },
	{ table: 'workload_scale_events', column: 'project_id', scan: false },
	{ table: 'workload_scaling', column: 'project_id' },
	{ table: 'workloads', column: 'project_id' },
];

/** `project_id` tables whose rows stay in the source org: its history of what the project did there. */
export const PROJECT_KEPT_TABLES = [
	'ai_jobs',
	'ai_usage_hourly',
	'email_messages',
	'usage_snapshots',
	'pipeline_deploys',
] as const;

/** `project_id` tables whose rows are deleted: links into the source org that cannot cross. */
export const PROJECT_DROPPED_TABLES = [
	'ai_key_limits',
	'ai_project_attachments',
	'share_links',
	'email_credentials',
	'pipeline_project_links',
	// A hook acts as the person who minted it, who may not belong to the target org (D383).
	'deploy_hooks',
	// The source org's answer to its recommended-alerts offer (D421); the target asks afresh.
	'alert_recommendations',
] as const;

/** `project_id` tables that block the move while they hold a row for the project. */
export const PROJECT_BLOCKING_TABLES = [
	'ai_server_attachments',
	'ai_servers',
	'user_pool_attachments',
	'github_runner_registrations',
	// A status page's own project (D425) stays with the page's org.
	'status_pages',
] as const;

/** `project_id` tables handled by hand: the registry namespace is the org slug. */
export const PROJECT_SPECIAL_TABLES = ['registry_repositories'] as const;

/** Tables keyed by an exclusively attached resource that moves with the project. */
export const RESOURCE_MOVED_TABLES: Readonly<Record<'databases' | 'storage_instances' | 'brokers' | 'app_volumes' | 'workloads' | 'deployments', readonly MovedTable[]>> = {
	databases: [
		{ table: 'databases', column: 'id' },
		{ table: 'database_backups', column: 'database_id' },
		{ table: 'database_credentials', column: 'database_id' },
		{ table: 'database_failover_drills', column: 'database_id' },
		{ table: 'database_failovers', column: 'database_id' },
		{ table: 'database_member_status', column: 'database_id' },
		{ table: 'database_moves', column: 'database_id' },
		{ table: 'database_pitr', column: 'database_id' },
		{ table: 'database_pitr_tasks', column: 'database_id' },
		{ table: 'database_public_access', column: 'database_id' },
		{ table: 'database_public_access_events', column: 'database_id' },
		{ table: 'database_public_access_nodes', column: 'database_id' },
		{ table: 'database_replicas', column: 'database_id' },
		{ table: 'database_replication', column: 'database_id' },
		{ table: 'database_rotations', column: 'database_id' },
		{ table: 'database_studio_sessions', column: 'database_id' },
		{ table: 'studio_saved_queries', column: 'database_id' },
	],
	storage_instances: [
		{ table: 'storage_instances', column: 'id' },
		{ table: 'storage_buckets', column: 'storage_id' },
		{ table: 'storage_keys', column: 'storage_id' },
		{ table: 'storage_share_links', column: 'storage_id' },
	],
	brokers: [
		{ table: 'brokers', column: 'id' },
		{ table: 'broker_log_events', column: 'broker_id', scan: false },
		{ table: 'broker_backlog_alerts', column: 'broker_id' },
	],
	app_volumes: [{ table: 'app_volume_snapshots', column: 'volume_id' }],
	workloads: [
		{ table: 'workload_usage', column: 'workload_id', scan: false },
		{ table: 'deployment_canaries', column: 'workload_id' },
	],
	deployments: [{ table: 'registry_pins', column: 'deployment_id' }],
};

/**
 * Resource-keyed tables that stay put: an event rule routing into a moved queue blocks the move,
 * and deliveries are the source org's history; storage replication with a peer blocks it.
 */
export const RESOURCE_KEPT_TABLES = [
	'ai_upload_rules',
	'event_rules',
	'event_deliveries',
	'storage_replication',
] as const;

interface ProjectRowLite {
	id: string;
	org_id: string;
	slug: string;
	name: string;
	deleted_at: number | null;
	production_access: string;
	preview_access: string;
	production_access_policy_id: string | null;
	preview_access_policy_id: string | null;
}

interface Resources {
	databases: Array<{ id: string; name: string; storage_mb: number; memory_mb: number; backup_target_id: string | null }>;
	storage: Array<{ id: string; name: string }>;
	brokers: Array<{ id: string; name: string }>;
	volumes: Array<{ id: string; name: string }>;
	workloads: string[];
	deployments: string[];
}

export class ProjectTransferService {
	constructor(private readonly ctx: CoreContext) {}

	/** Plan only: what would move, what would be cleared, and what blocks it now. */
	plan(principal: Principal, slug: string, raw: unknown): ProjectTransferPlan {
		return this.prepare(principal, slug, raw).plan;
	}

	async transfer(principal: Principal, slug: string, raw: unknown): Promise<ProjectTransferPlan | ProjectTransferResult> {
		const input = projectTransferSchema.parse(raw);
		const prepared = this.prepare(principal, slug, input);
		if (input.dryRun) return prepared.plan;
		const { plan, project, resources, refs } = prepared;
		if (plan.blockers.length > 0)
			throw new ConflictError(`"${project.slug}" cannot move yet: ${plan.blockers.join(' ')}`);

		// Images first, outside the transaction: a failed copy leaves everything where it was.
		for (const image of plan.moves.images) await this.ctx.registry.copyRepositoryAsSystem(image.from, image.to);

		const from = plan.from.id;
		const to = plan.to.id;
		let resealed = 0;
		const rewrite = (text: string): string => {
			const sealed = this.ctx.secrets.resealText(from, to, text);
			resealed += sealed.resealed;
			return refs.rewrite(sealed.text);
		};
		const now = this.ctx.now();
		this.ctx.sqlite.transaction(() => {
			this.remapReleases(project.id, from, to);
			this.moveRows({ table: 'projects', column: 'id' }, [project.id], to, rewrite);
			for (const table of PROJECT_MOVED_TABLES) this.moveRows(table, [project.id], to, rewrite);
			const byKind: Record<keyof typeof RESOURCE_MOVED_TABLES, string[]> = {
				databases: resources.databases.map((row) => row.id),
				storage_instances: resources.storage.map((row) => row.id),
				brokers: resources.brokers.map((row) => row.id),
				app_volumes: resources.volumes.map((row) => row.id),
				workloads: resources.workloads,
				deployments: resources.deployments,
			};
			for (const [kind, tables] of Object.entries(RESOURCE_MOVED_TABLES))
				for (const table of tables) this.moveRows(table, byKind[kind as keyof typeof RESOURCE_MOVED_TABLES], to, rewrite);
			for (const row of this.ctx.sqlite
				.query<{ id: string; ciphertext: string; nonce: string }, [string]>('SELECT id, ciphertext, nonce FROM secrets WHERE project_id = ?')
				.all(project.id)) {
				const next = this.ctx.secrets.reencrypt(from, to, row);
				this.ctx.sqlite.run('UPDATE secrets SET ciphertext = ?, nonce = ? WHERE id = ?', [next.ciphertext, next.nonce, row.id]);
				resealed++;
			}

			// Links into the source org: access policies, backup targets, bindings, shares, pipelines.
			this.ctx.sqlite.run(
				`UPDATE projects SET production_access_policy_id = NULL, preview_access_policy_id = NULL,
				   production_access = CASE production_access WHEN 'access' THEN 'platform' ELSE production_access END,
				   preview_access = CASE preview_access WHEN 'access' THEN 'platform' ELSE preview_access END,
				   updated_at = ? WHERE id = ?`,
				[now, project.id],
			);
			for (const db of resources.databases)
				if (db.backup_target_id && this.orgOwnsBackupTarget(from, db.backup_target_id))
					this.ctx.sqlite.run('UPDATE databases SET backup_target_id = NULL WHERE id = ?', [db.id]);
			const scopeIds = [project.id, ...Object.values(byKind).flat()];
			this.deleteIn('iam_bindings', 'scope_id', scopeIds, 'org_id = ?', [from]);
			this.deleteIn('iam_bindings', 'scope_parent_id', [project.id], 'org_id = ?', [from]);
			this.ctx.sqlite.run('DELETE FROM share_redemptions WHERE share_link_id IN (SELECT id FROM share_links WHERE project_id = ?)', [project.id]);
			for (const table of PROJECT_DROPPED_TABLES) this.ctx.sqlite.run(`DELETE FROM ${table} WHERE project_id = ?`, [project.id]);

			// The registry: the copies belong to the project in the target; the originals stay behind.
			for (const image of plan.moves.images)
				this.ctx.sqlite.run(
					`INSERT INTO registry_repositories (id, org_id, name, project_id, pushes, created_by, created_at)
					 VALUES (?, ?, ?, ?, 0, ?, ?)`,
					[newId('repo_'), to, image.to, project.id, principal.userId, now],
				);
			this.ctx.sqlite.run('UPDATE registry_repositories SET project_id = NULL WHERE org_id = ? AND project_id = ?', [from, project.id]);
			this.ctx.sqlite.run(
				'UPDATE registry_repositories SET deploy_project_id = NULL, deploy_tag = NULL WHERE org_id = ? AND deploy_project_id = ?',
				[from, project.id],
			);
			// Cron schedules left in the source org that call the project or its moved services (docs/CRON.md §6).
			this.ctx.cron.pauseForTransfer(
				from,
				{ projectId: project.id, databaseIds: byKind.databases, brokerIds: byKind.brokers },
				`Paused: ${project.slug} moved to another organisation, so this schedule's target is no longer here.`,
			);
		})();
		this.ctx.iam.touch(from);
		this.ctx.iam.touch(to);
		this.ctx.usage?.clearCache(from);
		this.ctx.usage?.clearCache(to);
		this.ctx.projects.bump(to);

		const args = { slug: project.slug, from, to, moves: plan.moves, cleared: plan.cleared, resealed };
		this.ctx.audit.record({ principal, action: 'project.transfer.out', resource: 'project', resourceId: project.id, args, result: 'ok' });
		this.ctx.audit.record({
			principal: { ...principal, orgId: to },
			action: 'project.transfer.in',
			resource: 'project',
			resourceId: project.id,
			args,
			result: 'ok',
		});
		return { ...plan, moved: true, resealed };
	}

	// ------------------------------------------------------------------ planning

	private prepare(principal: Principal, slug: string, raw: unknown) {
		if (principal.credential !== 'session')
			throw new CoreError('session_required', 'Moving a project to another organisation is done from the dashboard.', 403);
		const input = projectTransferSchema.parse(raw);
		const project = this.ctx.sqlite
			.query<ProjectRowLite, [string, string]>('SELECT * FROM projects WHERE org_id = ? AND slug = ?')
			.get(principal.orgId, slug);
		if (!project) throw new NotFoundError('Project');
		this.ctx.iam.require(principal, 'project:delete', { type: 'project', id: project.id });

		const to = input.orgId;
		if (to === principal.orgId) throw new ConflictError(`"${slug}" is already in that organisation.`);
		const membership = membershipIn(this.ctx.sqlite, to, principal.userId);
		if (!membership) throw new ForbiddenError('project:create', 'you are not a member of the target organisation');
		const target: Principal = {
			...buildPrincipal({ kind: 'user', userId: principal.userId, orgId: to, role: membership.role, platformAdmin: principal.platformAdmin }),
			credential: principal.credential,
			...(principal.verification ? { verification: principal.verification } : {}),
		};
		this.ctx.iam.require(target, 'project:create', { type: 'org' });

		const fromOrg = this.organization(principal.orgId);
		const toOrg = this.organization(to);
		if (!fromOrg || !toOrg) throw new NotFoundError('Organisation');

		const blockers: string[] = [];
		const cleared: string[] = [];
		if (project.deleted_at) blockers.push('It is in the trash; restore it first.');
		if (!this.ctx.orgs.isActive(to)) blockers.push(`${toOrg.name} is suspended or being deleted.`);
		try {
			this.ctx.quota.assertCanCreateProject(to);
		} catch (error) {
			blockers.push(error instanceof Error ? error.message : 'The target is at its project limit.');
		}
		if (this.ctx.relocations.isRelocating(project.id)) blockers.push('It is moving to another node; wait for that to finish.');

		const resources = this.resources(project.id, principal.orgId, blockers);
		for (const db of resources.databases) {
			try {
				this.ctx.moves.assertNotMoving(db);
			} catch {
				blockers.push(`Database "${db.name}" is moving to another node; wait for that to finish.`);
			}
			try {
				this.ctx.quota.assertCanCreateDatabase(to, null, db.storage_mb, db.memory_mb);
			} catch (error) {
				blockers.push(`Database "${db.name}": ${error instanceof Error ? error.message : 'over the target’s limit'}`);
			}
			if (db.backup_target_id && this.orgOwnsBackupTarget(principal.orgId, db.backup_target_id))
				cleared.push(`Database "${db.name}" backs up to ${fromOrg.name}'s backup target; it will use the platform default instead.`);
		}
		const taken = (table: string, names: string[]) =>
			names.filter((name) => this.ctx.sqlite.query(`SELECT 1 FROM ${table} WHERE org_id = ? AND name = ? AND deleted_at IS NULL`).get(to, name));
		for (const name of taken('databases', resources.databases.map((row) => row.name)))
			blockers.push(`${toOrg.name} already has a database called "${name}".`);
		for (const name of taken('storage_instances', resources.storage.map((row) => row.name)))
			blockers.push(`${toOrg.name} already has a storage instance called "${name}".`);
		for (const name of taken('brokers', resources.brokers.map((row) => row.name)))
			blockers.push(`${toOrg.name} already has a queue called "${name}".`);

		for (const pool of this.ctx.sqlite
			.query<{ name: string }, [string]>(
				'SELECT p.name FROM user_pool_attachments a JOIN user_pools p ON p.id = a.pool_id WHERE a.project_id = ?',
			)
			.all(project.id))
			blockers.push(`It uses the user pool "${pool.name}", which belongs to ${fromOrg.name}; detach it first.`);
		if (this.count('SELECT COUNT(*) AS n FROM github_runner_registrations WHERE project_id = ?', project.id) > 0)
			blockers.push('It runs GitHub Actions runners registered through this organisation; remove the runner first.');
		if (this.count("SELECT COUNT(*) AS n FROM pull_request_previews WHERE project_id = ? AND state != 'closed'", project.id) > 0)
			blockers.push('It has open pull request previews; tear them down first.');
		if (this.count('SELECT COUNT(*) AS n FROM pull_request_previews WHERE preview_project_id = ?', project.id) > 0)
			blockers.push('It is a pull request preview; it moves with its project.');
		if (this.count('SELECT COUNT(*) AS n FROM status_pages WHERE project_id = ?', project.id) > 0)
			blockers.push('It serves one of this organisation’s status pages; delete the status page first.');
		if (resources.brokers.length > 0)
			for (const rule of this.ctx.sqlite
				.query<{ source: string; queue: string }, string[]>(
					`SELECT source, queue FROM event_rules WHERE broker_id IN (${resources.brokers.map(() => '?').join(',')})`,
				)
				.all(...resources.brokers.map((row) => row.id)))
				blockers.push(`An event rule routes ${rule.source} events into the queue "${rule.queue}", which would move; delete the rule first.`);
		if (
			resources.storage.length > 0 &&
			this.ctx.sqlite
				.query(
					`SELECT 1 FROM storage_replication WHERE source_id IN (${resources.storage.map(() => '?').join(',')}) OR target_id IN (${resources.storage.map(() => '?').join(',')})`,
				)
				.get(...resources.storage.map((row) => row.id), ...resources.storage.map((row) => row.id))
		)
			blockers.push('Its storage replicates to another instance; remove the replica first.');

		// Image references into the source org's registry namespace are copied to the target's.
		const refs = this.registryRefs(project.id, fromOrg.slug, toOrg.slug, resources);
		for (const image of refs.images)
			if (this.ctx.sqlite.query('SELECT 1 FROM registry_repositories WHERE name = ?').get(image.to))
				blockers.push(`The registry repository "${image.to}" already exists in ${toOrg.name}.`);
		if (refs.images.length > 0 && !this.ctx.registry.enabled())
			blockers.push('Its images are in the platform registry, which is off, so they cannot be copied.');

		if (project.production_access_policy_id || project.preview_access_policy_id)
			cleared.push(`Its Yoal Access policies belong to ${fromOrg.name}; protected environments fall back to platform sign-in.`);
		const count = (sql: string) => this.count(sql, project.id);
		const bindings = this.count(
			"SELECT COUNT(*) AS n FROM iam_bindings WHERE org_id = ? AND (scope_id = ? OR scope_parent_id = ?)",
			principal.orgId,
			project.id,
			project.id,
		);
		if (bindings) cleared.push(`${bindings} project-level access ${bindings === 1 ? 'grant is' : 'grants are'} removed; grant access again in ${toOrg.name}.`);
		if (count("SELECT COUNT(*) AS n FROM share_links WHERE project_id = ? AND revoked_at IS NULL"))
			cleared.push('Its share links stop working.');
		const schedules = this.ctx.cron.targeting(principal.orgId, {
			projectId: project.id,
			databaseIds: resources.databases.map((row) => row.id),
			brokerIds: resources.brokers.map((row) => row.id),
		});
		if (schedules.length)
			cleared.push(
				`${schedules.length === 1 ? 'The cron schedule' : `${schedules.length} cron schedules`} ${schedules.map((item) => item.name).join(', ')} in ${fromOrg.name} ${schedules.length === 1 ? 'is' : 'are'} paused; recreate ${schedules.length === 1 ? 'it' : 'them'} in ${toOrg.name}.`,
			);
		if (count('SELECT COUNT(*) AS n FROM email_credentials WHERE project_id = ? AND revoked_at IS NULL'))
			cleared.push(`Its email sending credentials belong to ${fromOrg.name}'s email domains and are revoked.`);
		if (count('SELECT COUNT(*) AS n FROM pipeline_project_links WHERE project_id = ?'))
			cleared.push(`${fromOrg.name}'s pipelines stop deploying to it.`);
		if (resources.workloads.length > 0)
			cleared.push(`Its workload identity becomes a new service account in ${toOrg.name}, with no permissions until you grant them.`);

		const plan: ProjectTransferPlan = {
			project: { id: project.id, slug: project.slug, name: project.name },
			from: fromOrg,
			to: toOrg,
			moves: {
				databases: resources.databases.map((row) => row.name),
				storage: resources.storage.map((row) => row.name),
				brokers: resources.brokers.map((row) => row.name),
				volumes: resources.volumes.map((row) => row.name),
				images: refs.images,
			},
			cleared,
			blockers,
		};
		return { plan, project, resources, refs };
	}

	/** The project's resources; an org resource that another project also uses blocks the move. */
	private resources(projectId: string, orgId: string, blockers: string[]): Resources {
		const exclusive = <T extends { id: string; name: string }>(attachments: string, column: string, table: string, extra = ''): T[] => {
			const rows = this.ctx.sqlite
				.query<T, [string, string]>(
					`SELECT r.id, r.name${extra} FROM ${table} r
					  WHERE r.org_id = ? AND r.id IN (SELECT ${column} FROM ${attachments} WHERE project_id = ?)`,
				)
				.all(orgId, projectId);
			return rows.filter((row) => {
				const others = this.ctx.sqlite
					.query<{ slug: string }, [string, string]>(
						`SELECT p.slug FROM ${attachments} a JOIN projects p ON p.id = a.project_id WHERE a.${column} = ? AND a.project_id != ?`,
					)
					.all(row.id, projectId);
				if (others.length > 0)
					blockers.push(`"${row.name}" is also attached to ${others.map((other) => other.slug).join(', ')}; detach it there first, or move those too.`);
				return true;
			});
		};
		return {
			databases: exclusive<Resources['databases'][number]>(
				'database_attachments',
				'database_id',
				'databases',
				', r.storage_mb, r.memory_mb, r.backup_target_id',
			),
			storage: exclusive('storage_attachments', 'storage_id', 'storage_instances'),
			brokers: exclusive('broker_attachments', 'broker_id', 'brokers'),
			volumes: this.ctx.sqlite.query<{ id: string; name: string }, [string]>('SELECT id, name FROM app_volumes WHERE project_id = ?').all(projectId),
			workloads: this.ctx.sqlite.query<{ id: string }, [string]>('SELECT id FROM workloads WHERE project_id = ?').all(projectId).map((row) => row.id),
			deployments: this.ctx.sqlite.query<{ id: string }, [string]>('SELECT id FROM deployments WHERE project_id = ?').all(projectId).map((row) => row.id),
		};
	}

	/**
	 * Every `<registry host>/<source slug>/<repo>` the moved rows mention, plus the repositories
	 * linked to the project, with the name each gets in the target's namespace.
	 */
	private registryRefs(projectId: string, fromSlug: string, toSlug: string, resources: Resources) {
		const host = this.ctx.registry.enabled() ? this.ctx.registry.host() : null;
		const names = new Set<string>(
			this.ctx.sqlite
				.query<{ name: string }, [string]>('SELECT name FROM registry_repositories WHERE project_id = ?')
				.all(projectId)
				.map((row) => row.name)
				.filter((name) => name.startsWith(`${fromSlug}/`)),
		);
		const pattern = host ? new RegExp(`${escape(host)}/${escape(fromSlug)}/([a-z0-9][a-z0-9._/-]*[a-z0-9])`, 'g') : null;
		if (pattern) {
			const scan = (table: string, column: string, ids: string[]) => {
				if (ids.length === 0) return;
				for (const row of this.ctx.sqlite
					.query<Record<string, unknown>, string[]>(`SELECT * FROM ${table} WHERE ${column} IN (${ids.map(() => '?').join(',')})`)
					.all(...ids))
					for (const value of Object.values(row))
						if (typeof value === 'string') for (const match of value.matchAll(pattern)) names.add(`${fromSlug}/${match[1]}`);
			};
			scan('projects', 'id', [projectId]);
			for (const table of ['workloads', 'deployments', 'jobs', 'builds']) scan(table, 'project_id', [projectId]);
			scan('registry_pins', 'deployment_id', resources.deployments);
		}
		const images = [...names].sort().map((from) => ({ from, to: `${toSlug}/${from.slice(fromSlug.length + 1)}` }));
		const rewrite = (text: string): string => {
			if (!host || images.length === 0) return text;
			let out = text;
			for (const image of images)
				out = out.replace(new RegExp(`${escape(host)}/${escape(image.from)}(?![a-z0-9._/-])`, 'g'), `${host}/${image.to}`);
			return out;
		};
		return { images, rewrite };
	}

	// ------------------------------------------------------------------ applying

	/** Rewrite and re-own every row of `table` whose `column` is one of `ids`. */
	private moveRows(spec: MovedTable, ids: string[], toOrg: string, rewrite: (text: string) => string): void {
		if (ids.length === 0) return;
		const columns = this.columns(spec.table);
		const hasOrg = columns.has('org_id');
		for (let i = 0; i < ids.length; i += 400) {
			const chunk = ids.slice(i, i + 400);
			const where = `${spec.column} IN (${chunk.map(() => '?').join(',')})`;
			if (spec.scan === false) {
				if (hasOrg) this.ctx.sqlite.run(`UPDATE ${spec.table} SET org_id = ? WHERE ${where}`, [toOrg, ...chunk]);
				continue;
			}
			const rows = this.ctx.sqlite
				.query<Record<string, unknown>, string[]>(`SELECT rowid AS __rowid, * FROM ${spec.table} WHERE ${where}`)
				.all(...chunk);
			for (const row of rows) {
				const changes: Record<string, unknown> = {};
				for (const [column, value] of Object.entries(row)) {
					if (column === '__rowid' || column === 'org_id' || typeof value !== 'string') continue;
					const next = rewrite(value);
					if (next !== value) changes[column] = next;
				}
				if (hasOrg) changes.org_id = toOrg;
				const keys = Object.keys(changes);
				if (keys.length === 0) continue;
				this.ctx.sqlite.run(`UPDATE ${spec.table} SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE rowid = ?`, [
					...(keys.map((key) => changes[key]) as Array<string | number | null>),
					row.__rowid as number,
				]);
			}
		}
	}

	/**
	 * Releases are shared within an org by content hash (`releases_org_sha_idx`), so a moved
	 * deployment points at the target org's row for the same artifact, created if it has none.
	 * The source keeps its rows; its other projects may use them.
	 */
	private remapReleases(projectId: string, fromOrg: string, toOrg: string): void {
		const used = new Set<string>();
		for (const sql of [
			'SELECT release_id AS id FROM deployments WHERE project_id = ?',
			'SELECT release_id AS id FROM builds WHERE project_id = ?',
			'SELECT release_id AS id FROM release_command_runs WHERE project_id = ?',
		])
			for (const row of this.ctx.sqlite.query<{ id: string | null }, [string]>(sql).all(projectId)) if (row.id) used.add(row.id);
		for (const id of used) {
			const release = this.ctx.sqlite
				.query<Record<string, unknown>, [string, string]>('SELECT * FROM releases WHERE id = ? AND org_id = ?')
				.get(id, fromOrg);
			if (!release) continue;
			let targetId = this.ctx.sqlite
				.query<{ id: string }, [string, string]>('SELECT id FROM releases WHERE org_id = ? AND sha256 = ?')
				.get(toOrg, release.sha256 as string)?.id;
			if (!targetId) {
				targetId = newId('rel_');
				const columns = Object.keys(release);
				const values = columns.map((column) => (column === 'id' ? targetId : column === 'org_id' ? toOrg : release[column]));
				this.ctx.sqlite.run(
					`INSERT INTO releases (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
					values as Array<string | number | null>,
				);
			}
			for (const table of ['deployments', 'builds', 'release_command_runs'])
				this.ctx.sqlite.run(`UPDATE ${table} SET release_id = ? WHERE project_id = ? AND release_id = ?`, [targetId, projectId, id]);
		}
	}

	private deleteIn(table: string, column: string, ids: string[], extra: string, params: string[]): void {
		for (let i = 0; i < ids.length; i += 400) {
			const chunk = ids.slice(i, i + 400);
			this.ctx.sqlite.run(`DELETE FROM ${table} WHERE ${extra} AND ${column} IN (${chunk.map(() => '?').join(',')})`, [...params, ...chunk]);
		}
	}

	private orgOwnsBackupTarget(orgId: string, targetId: string): boolean {
		return Boolean(this.ctx.sqlite.query('SELECT 1 FROM backup_targets WHERE id = ? AND org_id = ?').get(targetId, orgId));
	}

	private organization(orgId: string): { id: string; name: string; slug: string } | undefined {
		return (
			this.ctx.sqlite
				.query<{ id: string; name: string; slug: string }, [string]>('SELECT id, name, slug FROM organization WHERE id = ?')
				.get(orgId) ?? undefined
		);
	}

	private count(sql: string, ...params: string[]): number {
		return this.ctx.sqlite.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0;
	}

	readonly #columns = new Map<string, Set<string>>();
	private columns(table: string): Set<string> {
		let columns = this.#columns.get(table);
		if (!columns) {
			columns = new Set(this.ctx.sqlite.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));
			this.#columns.set(table, columns);
		}
		return columns;
	}
}

function escape(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
