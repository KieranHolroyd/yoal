import * as z from 'zod';
import { backupTargetCreateSchema, backupTargetDefaultSetSchema } from '@yoal/contracts';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** Backup targets and locations (D255, D291). */
export function registerBackupTargetTools({ tool, principal }: McpToolContext): void {
	tool(
		'list_backup_targets',
		{
			title: 'List backup targets',
			description:
				'List local and S3-compatible backup targets for this org and the platform default. Credentials are never returned.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async () => run(() => ({ targets: core.backupTargets.list(principal) })),
	);

	tool(
		'create_backup_target',
		{
			title: 'Create backup target',
			description:
				'Create a local directory, network share (a folder on a read-write SMB/NFS share from System → Disks & shares → Network shares, kind "share") ' +
				'or S3-compatible backup target (R2, RustFS, MinIO, Garage, Backblaze, Wasabi). ' +
				'Credentials are sealed and never returned here; use the dashboard or API for the one-time reveal. ' +
				'Test it with test_backup_target before relying on it.',
			inputSchema: backupTargetCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update'),
		},
		async (input) =>
			run(() => ({ target: core.backupTargets.create(principal, input).target })),
	);

	tool(
		'test_backup_target',
		{
			title: 'Test backup target',
			description:
				'Probe a backup target (bucket/head, put, list and delete when allowed) and record its status. ' +
				'Returns capabilities and a clear error; never credentials.',
			inputSchema: z.object({ target: z.string().describe('Backup target id from list_backup_targets') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:update'),
		},
		async ({ target }) => run(() => ({ result: core.backupTargets.testConnection(principal, target) })),
	);

	tool(
		'get_backup_locations',
		{
			title: 'Get backup locations',
			description:
				'Where each service\'s next backup goes (databases, pitr, app-volumes, kubernetes) and why, plus the org and ' +
				'platform defaults that decide it. A database, volume or cluster can also choose its own target (see ' +
				'get_database backups.target, list_volumes backupTarget, get_k8s_cluster backup.target). Credentials are never returned.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async () => run(() => core.backupTargets.locations(principal)),
	);

	tool(
		'set_backup_target_default',
		{
			title: 'Set backup target default',
			description:
				'Send a service\'s future backups to a backup target (id or name), or clear the default with `target: null`. ' +
				'`service` is all, databases, pitr, app-volumes or kubernetes; a service default wins over `all`. PITR needs an ' +
				'object store whose key can delete, and only applies when PITR is next turned on. Existing backups stay where ' +
				'they were written. `platform: true` sets the platform default (platform admins, platform targets only).',
			inputSchema: backupTargetDefaultSetSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:update'),
		},
		async (input) => run(() => core.backupTargets.setDefault(principal, input)),
	);
}
