import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	databaseAttachSchema,
	databaseBackupCreateSchema,
	databaseBackupPolicySchema,
	databasePitrBackupSchema,
	databasePitrPolicySchema,
	databasePitrRestoreSchema,
	databaseCreateSchema,
	databaseRestartSchema,
	databaseRestoreSchema,
	databaseUpdateSchema,
	serviceRestartSchema,
	type DatabaseView,
} from '@yoal/contracts';
import { core } from '../core';
import { legacyLogRead } from '../mcp-logs';
import {
	requires,
	requiresWith,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	type McpToolContext,
} from './registry';
import { databaseLastHour } from './helpers';

/** Managed databases (docs/DATABASES.md). */
export function registerDatabaseTools({ tool, principal, era }: McpToolContext): void {
	// --- managed databases (docs/DATABASES.md; no credentials or purge over MCP, D58/D53) ----
	const connectionNote =
		'Attached apps get <PREFIX>_URL, _HOST, _PORT, _USER, _PASSWORD and _NAME injected at activation (PREFIX defaults to DATABASE; ' +
		'MONGODB for MongoDB, which also gets _URI; REDIS for Valkey/Redis; CLICKHOUSE for ClickHouse, whose URL is its HTTP interface), ' +
		"so read the URL from the environment; never hard-code credentials. An app must run on the database's node: " +
		"placement `auto` handles that, an explicit placement on another node is rejected.";

	tool(
		'list_databases',
		{
			title: 'List databases',
			description: 'List managed databases (every engine) in the org with status, node, size and attached projects.',
			inputSchema: z.object({
				includeDeleted: z.boolean().default(false).describe('Also list databases in the trash'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ includeDeleted }) => run(() => ({ databases: core.databases.list(principal, { includeDeleted }) })),
	);

	tool(
		'get_database',
		{
			title: 'Get database',
			description:
				'Get one managed database: status, node, limits, attachments, the largest tables, and a last-hour summary ' +
				'(latest size vs the storage budget, connections vs max_connections, cache hit ratio, and the queries, transactions, memory and key counts the engine reports). Never includes credentials.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) =>
			run(async () => {
				const view = core.databases.get(principal, database, { includeDeleted: true });
				return { ...view, lastHour: await databaseLastHour(principal, view) };
			}),
	);

	tool(
		'get_database_public_access',
		{
			title: 'Get database public access',
			description:
				'Show whether a managed database is reachable from outside Yoal (D241): status, host and port, the allowed source CIDRs, ' +
				'the Postgres roles the proxy lets in, expiry, per-ingress listener state and recent refusals. Read-only: enabling, ' +
				'widening or turning it off is a dashboard or CLI action (`yoal db public-access`). Never includes a password.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) => run(async () => core.databasePublicAccess.get(principal, database)),
	);

	tool(
		'get_database_logs',
		{
			title: 'Get database logs',
			description:
				'Return recent container log lines for a managed database (the agent drains the unit journal). ' +
				'Use `after` as a cursor to poll for new lines; `level` and `q` filter server-side.',
			inputSchema: z.object({
				database: z.string().describe('Database name'),
				after: z.number().int().nonnegative().optional().describe('Return lines after this cursor'),
				limit: z.number().int().min(1).max(2000).default(200),
				level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
				q: z.string().max(200).optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read', 'logs:read'),
		},
		async ({ database, after, limit, level, q }) =>
			run(() => {
				const view = core.databases.requireRow(principal, database, { includeDeleted: true });
				return legacyLogRead(principal, { kind: 'database', id: view.id }, { after, limit, level, q });
			}),
	);

	tool(
		'create_database',
		{
			title: 'Create database',
			description:
				'Create a managed database. `engine` is postgres (default; 17 or 16), mysql (8.4 or 9.7), mariadb (11.8 or 11.4), ' +
				'mongodb (8.0 or 9.0), valkey (9.1 or 8.1, Redis-compatible), redis (8.10 or 8.8) or clickhouse (26.8 or 26.3, ' +
				'analytics; at least 1 GB memory, default 2 GB). Pooling, extensions, metrics and PITR are Postgres-only; every engine ' +
				'has backups (its native dump format); ClickHouse has no studio yet. Pass `project` to attach it in the same call; ' +
				"the database is then placed on that project's node. Postgres only: `replicas` (0–5) adds streaming read replicas in the " +
				'same call, each on another data node (`spread: "zone"` for another zone); the create is refused when the fleet cannot hold ' +
				`them all, and each replica reserves the database's memory. ${connectionNote}`,
			inputSchema: databaseCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith(['database:create'], (args) => (args.project ? ['project:update'] : [])),
		},
		async (input) =>
			run(() => {
				const view = core.databases.create(principal, input);
				const attached = view.attachments[0];
				return {
					database: view,
					nextSteps: attached
						? [
								`"${attached.projectSlug}" receives ${attached.envNames.join(', ')} at its next activation (a running app restarts on its own).`,
								`The database starts on node "${view.nodeName ?? view.nodeId}"; follow it with get_database.`,
							]
						: [
								`Attach it to an app with attach_database({ project, database: "${view.name}" }).`,
								`The database starts on node "${view.nodeName ?? view.nodeId}"; follow it with get_database.`,
							],
				};
			}),
	);

	tool(
		'list_database_backups',
		{
			title: 'List database backups',
			description:
				'List logical backups for one database with size, checksum, age, whether a restore has been verified and the target each was written to (`target.available` is false when that target was deleted). ' +
				'Restores and retention always use the recorded target; no credentials are returned.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) =>
			run(() => ({
				database,
				backups: core.databases.listBackups(principal, database),
				policy: core.databases.backupPolicy(principal, database),
			})),
	);

	tool(
		'backup_database',
		{
			title: 'Back up database',
			description:
				'Queue an on-demand backup in the engine\'s native format (`pg_dump -Fc`, mysqldump, mongodump, an RDB snapshot or a ClickHouse BACKUP archive). The node streams it to the backup target that applies now, which the backup records; follow it with ' +
				'list_database_backups. Agents should call this before a risky migration.',
			inputSchema: databaseBackupCreateSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...input }) =>
			run(() => {
				const backup = core.databases.createBackup(principal, database, input);
				return {
					backup,
					nextSteps: ['The database node picks the task up on its next pull; poll list_database_backups.'],
				};
			}),
	);

	tool(
		'restore_database',
		{
			title: 'Restore database backup',
			description:
				'Restore a backup into a brand-new database (never in place). The new instance gets new credentials and its node ' +
				'restores the dump with the engine\'s own tool, then runs a verification query. Requires a completed backup from list_database_backups.',
			inputSchema: databaseRestoreSchema.extend({
				database: z.string().describe('Source database name'),
				backupId: z.string().describe('Backup id'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith(['database:create'], (args) => (args.project ? ['project:update'] : [])),
		},
		async ({ database, backupId, ...input }) =>
			run(() => {
				const view = core.databases.restoreBackup(principal, database, backupId, input);
				return {
					database: view,
					nextSteps: [
						`The node restores into "${view.name}" and verifies it; follow get_database until backup.pendingRestoreId is null.`,
						`Connect an app with attach_database({ project, database: "${view.name}" }).`,
					],
				};
			}),
	);

	tool(
		'set_database_backup_policy',
		{
			title: 'Set database backup policy',
			description:
				'Change the schedule, retention, enabled flag or backup target for logical backups. The schedule is a five-field ' +
				'UTC cron expression; retention never removes the newest good backup. `target` (id or name) sends this ' +
				'database\'s next dumps there; `target: null` follows the org\'s database default again (get_backup_locations). ' +
				'`enabled` and `schedule` are always written: leaving them out sets enabled true and the default schedule (03:00 UTC), so pass the current values from get_database when you change only retention or target. Omitted `retentionDays` and `target` keep their values.',
			inputSchema: databaseBackupPolicySchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...input }) =>
			run(() => ({ policy: core.databases.setBackupPolicy(principal, database, input) })),
	);

	// ---------------------------------------------------------------- point-in-time recovery (docs/PITR.md)

	tool(
		'get_database_pitr',
		{
			title: 'Get database PITR status',
			description:
				'Point-in-time recovery state for one PostgreSQL database: whether WAL archiving is on, archive health, the last ' +
				'base backup and the recoverable window (`recoverableFrom` → `recoverableTo`, from the node\'s check every 15 minutes). ' +
				'A restore target must fall inside that window. Offered while YOAL_FEATURE_PITR is on; never returns repository credentials.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			feature: 'PITR',
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) => run(() => ({ pitr: core.databases.pitrStatus(principal, database) })),
	);

	tool(
		'set_database_pitr',
		{
			title: 'Turn database PITR on or off',
			description:
				'Enable or disable point-in-time recovery for a PostgreSQL 18 database on the standard image (needs YOAL_FEATURE_PITR ' +
				'and a pgBackRest repository on the control plane). Enabling restarts the database on the PITR image and queues the ' +
				'first full base backup; the recoverable window appears once the node reports it. Disabling stops WAL archiving. ' +
				'`target` (id or name, an object store) keeps the repository on that backup target; omitted uses the PITR default, ' +
				'else the yoal.env repository. A repository cannot move while PITR is on.',
			inputSchema: databasePitrPolicySchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			feature: 'PITR',
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...input }) =>
			run(() => ({
				pitr: core.databases.setPitrPolicy(principal, database, input),
				nextSteps: input.enabled
					? ['Poll get_database_pitr until lastBaseBackupAt and recoverableFrom are set before relying on a restore.']
					: [],
			})),
	);

	tool(
		'backup_database_pitr',
		{
			title: 'Take a PITR base backup',
			description:
				'Queue a pgBackRest base backup (full, diff or incr; default full) for a database with PITR on. Weekly full and daily ' +
				'differential backups already run on their own; take one before a risky change to shorten the WAL a restore must replay.',
			inputSchema: databasePitrBackupSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			feature: 'PITR',
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...input }) =>
			run(() => ({
				task: core.databases.pitrBackup(principal, database, input),
				nextSteps: ['The node runs it on its next pull; follow lastBaseBackupAt in get_database_pitr.'],
			})),
	);

	tool(
		'restore_database_to_time',
		{
			title: 'Restore database to a point in time',
			description:
				'Restore a PITR-enabled database to a moment (ISO 8601 with an offset or Z) into a brand-new database on the same node ' +
				'(never in place). The time must be inside the recoverable window from get_database_pitr. The new database gets its own ' +
				'credentials, stays pending until the node has replayed WAL and verified a login, and has scheduled dumps paused until then.',
			inputSchema: databasePitrRestoreSchema.extend({ database: z.string().describe('Source database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			feature: 'PITR',
			scopeChallenge: requires('database:create'),
		},
		async ({ database, ...input }) =>
			run(() => {
				const view = core.databases.restoreToTimestamp(principal, database, input);
				return {
					database: view,
					nextSteps: [
						`Follow get_database("${view.name}") until it is running; get_database_pitr("${database}") shows verifiedAt.`,
						`Compare rows, then attach_database({ project, database: "${view.name}" }).`,
					],
				};
			}),
	);

	tool(
		'restart_services',
		{
			title: 'Restart managed services',
			description:
				'Restart all managed databases, all storage instances, or both. Each item is an ordinary restart request ' +
				'(generation bump); the nodes apply them on their next pull. Returns per-item skips, never credentials.',
			inputSchema: serviceRestartSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith([], (args) => {
				const scope = typeof args.scope === 'string' ? args.scope : 'all';
				return scope === 'databases'
					? ['database:update']
					: scope === 'storage'
						? ['storage:update']
						: ['database:update', 'storage:update'];
			}),
		},
		async (input) =>
			run(() => {
				const result = core.serviceActions.restart(principal, input);
				return {
					...result,
					nextSteps: [
						'The nodes restart the selected containers on their next pull; follow each service status in the dashboard.',
					],
				};
			}),
	);

	tool(
		'backup_all_databases',
		{
			title: 'Back up all databases',
			description:
				'Queue a logical backup for every live database that is not already backing up. Returns the queued names and ' +
				'per-database skips (for example an attached database that is already running a backup).',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update'),
		},
		async () =>
			run(() => {
				const result = core.serviceActions.backupAllDatabases(principal);
				return {
					...result,
					nextSteps: ['The nodes upload the dumps on their next pull; follow each database Backups panel.'],
				};
			}),
	);

	tool(
		'update_database',
		{
			title: 'Update database',
			description:
				'Resize a database (memory, CPU, storage budget), turn the PgBouncer pooler on or off, set the enabled ' +
				'PostgreSQL extensions (the full list; removing one never drops it), or move MySQL, MariaDB, Valkey, Redis ' +
				'or ClickHouse forward to a newer listed version in place. Downgrades, MongoDB version changes and ' +
				'PostgreSQL major changes are refused; a Postgres major goes through the upgrade planner. A version, ' +
				'pooler or extension change restarts the database on its node; memory and CPU limits apply at its next ' +
				'restart (restart_database). The data is kept.',
			inputSchema: z.object({ database: z.string().describe('Database name'), ...databaseUpdateSchema.shape }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...patch }) =>
			run(() => ({
				database: core.databases.update(principal, database, patch),
				nextSteps: ['Follow get_database until it is running again; call restart_database to apply new limits now.'],
			})),
	);

	tool(
		'restart_database',
		{
			title: 'Restart database',
			description:
				'Restart the database container (and its PgBouncer sidecar), or only the pooler. The node picks the ' +
				'request up on its next pull; attached apps keep their connection settings and reconnect automatically.',
			inputSchema: databaseRestartSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, target }) =>
			run(() => {
				const view = core.databases.restart(principal, database, { target });
				return {
					database: view,
					target,
					nextSteps: [
						target === 'pooler'
							? 'The pooler restarts without touching Postgres; follow the database status for readiness.'
							: 'The database restarts on its node; follow get_database until it is running again.',
					],
				};
			}),
	);

	tool(
		'attach_database',
		{
			title: 'Attach database',
			description:
				`Connect a database to a process or container project. ${connectionNote} ` +
				'Attaching re-activates (restarts) a running app; no redeploy is needed if it already runs on the database node. ' +
				'Pass `credential` (an id from list_database_credentials, or app/readonly/backup when there is exactly one ready) to connect ' +
				'as a named Postgres credential instead of the owner; such an attachment connects directly and gets no _POOL_* variables.',
			inputSchema: databaseAttachSchema.extend({ project: z.string().describe('Project slug') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update', 'project:update'),
		},
		async ({ project, ...input }) =>
			run(() => {
				const result = core.databases.attach(principal, core.projects.requireRow(principal, project), input);
				return {
					...result,
					nextSteps: [
						`Read ${result.attachment.envPrefix}_URL in the app; it is injected at activation.`,
						...(result.warning ? [result.warning] : []),
					],
				};
			}),
	);

	tool(
		'detach_database',
		{
			title: 'Detach database',
			description:
				'Disconnect a database from a project. The app restarts without its <PREFIX>_* variables; the database and its data are untouched.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				database: z.string().describe('Database name'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('database:update', 'project:update'),
		},
		async ({ project, database }) =>
			run(() => {
				core.databases.detach(principal, core.projects.requireRow(principal, project), database);
				return { ok: true, project, database };
			}),
	);

	tool(
		'delete_database',
		{
			title: 'Delete database',
			description:
				'Soft-delete a database: its container stops, the data stays on the node and it can be restored for the trash period (7 days by default). ' +
				'Refused while projects are attached (detach_database first). Requires confirmation. Permanent deletion is dashboard/CLI only.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('database:read', 'database:delete'),
		},
		async ({ database }, ctx) => {
			if (era === 'assistant')
				return run(() => {
					const view = core.databases.delete(principal, database);
					return {
						ok: true,
						database: view.name,
						restorable: true,
						restoreBefore: view.purgeAt
					};
				});
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting database "${database}" needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/databases/${encodeURIComponent(database)}`,
					),
				};
			const key = `confirm_delete_database:${database}`;
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this target) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_database', database);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: database "${database}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				// Fail before prompting when the delete can't succeed (unknown, or still attached).
				let view: DatabaseView;
				try {
					view = core.databases.get(principal, database);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (view.attachments.length > 0)
					return {
						isError: true,
						...text(
							`Database "${database}" is attached to ${view.attachments.map((item) => item.projectSlug).join(', ')}. ` +
								'Detach it with detach_database first.',
						),
					};
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Delete database "${database}"? Its container stops now; the data stays on node ` +
								`"${view.nodeName ?? view.nodeId}" and it can be restored for ${core.policies.get().trashDays} days.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_database', database),
				});
			}
			return run(() => {
				const view = core.databases.delete(principal, database);
				return {
					ok: true,
					database: view.name,
					restorable: true,
					restoreBefore: view.purgeAt,
					nextSteps: ['A human can restore it from the dashboard or with `yoal db restore`.'],
				};
			});
		},
	);
}
