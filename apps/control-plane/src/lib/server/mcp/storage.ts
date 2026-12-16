import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	bucketCreateSchema,
	bucketUpdateSchema,
	bucketNameSchema,
	storageAttachSchema,
	storageKeyCreateSchema,
	storageCreateSchema,
	storageObjectKeySchema,
	type StorageView,
	type StorageKeyView,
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
import { storageLastHour, defaultStorageGrants } from './helpers';

/** Managed object storage (docs/OBJECT-STORAGE.md). */
export function registerStorageTools({ tool, principal, era }: McpToolContext): void {
	// --- managed object storage (docs/OBJECT-STORAGE.md; no key reveal, bucket force-delete or purge over MCP) ----
	const storageNote =
		'Attached apps get a scoped key injected at activation as <PREFIX>_ENDPOINT_URL, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY, _REGION ' +
		'and _FORCE_PATH_STYLE, plus _BUCKET when exactly one bucket is granted and _PUBLIC_ENDPOINT_URL when the instance is public. ' +
		'PREFIX defaults to S3; use AWS to get the names the AWS SDKs read on their own (AWS_ENDPOINT_URL, AWS_ACCESS_KEY_ID, …). ' +
		'Clients must use path-style addressing (forcePathStyle: true / addressing_style "path"); never hard-code keys. ' +
		"A private instance is reachable only from apps on its node (placement `auto` handles that); a public one from anywhere.";

	tool(
		'list_storage',
		{
			title: 'List object storage',
			description:
				'List managed S3-compatible object storage instances (RustFS) in the org with status, node, usage, buckets and attached projects.',
			inputSchema: z.object({
				includeDeleted: z.boolean().default(false).describe('Also list instances in the trash'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ includeDeleted }) => run(() => ({ storage: core.storage.list(principal, { includeDeleted }) })),
	);

	tool(
		'get_storage',
		{
			title: 'Get object storage',
			description:
				'Get one object storage instance: status, node, endpoints, buckets (access, size, objects), attachments and a last-hour ' +
				'summary (bytes used vs the storage budget, objects, memory). Never includes keys.',
			inputSchema: z.object({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage }) =>
			run(async () => {
				const view = core.storage.get(principal, storage, { includeDeleted: true });
				return { ...view, lastHour: await storageLastHour(principal, view.name, view.storageMb) };
			}),
	);

	tool(
		'list_storage_replicas',
		{
			title: 'List storage replicas',
			description:
				'List the bucket replication links an object storage instance takes part in, as source or target (read-only): the other ' +
				'instance, buckets, status and lag. Adding or removing a replica changes placement, so it is dashboard, REST and CLI only.',
			inputSchema: z.object({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage }) => run(() => ({ storage, replicas: core.storageReplication.list(principal, storage) })),
	);

	tool(
		'list_objects',
		{
			title: 'List bucket objects',
			description:
				'List objects and folder prefixes in a managed storage bucket. Use delimiter "/" (the default) for a folder view, ' +
				'`prefix` to descend, and `token` to continue a truncated listing. Object contents are not returned.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				bucket: bucketNameSchema,
				prefix: z.string().max(1024).default(''),
				delimiter: z.string().max(1).default('/'),
				token: z.string().max(2048).optional(),
				limit: z.number().int().min(1).max(1000).default(100),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage, bucket, prefix, delimiter, token, limit }) =>
			run(() => core.storageObjects.list(principal, storage, { bucket, prefix, delimiter, token, limit })),
	);

	tool(
		'presign_object',
		{
			title: 'Presign an object URL',
			description:
				'Create a short-lived presigned GET or PUT URL for one object. Only public storage instances have a browser-reachable ' +
				'endpoint; private instances are reachable through the dashboard, the CLI or an attached app. The URL carries a signature, not the root key.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				bucket: bucketNameSchema,
				key: storageObjectKeySchema,
				method: z.enum(['GET', 'PUT']).default('GET'),
				expiresIn: z.number().int().min(60).max(604_800).default(3600).describe('Seconds (max 7 days)'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage, bucket, key, method, expiresIn }) =>
			run(() => core.storageObjects.presign(principal, storage, bucket, { key, method, expiresIn })),
	);

	tool(
		'create_object_folder',
		{
			title: 'Create an object folder',
			description:
				'Create a folder marker (a zero-byte object whose key ends in "/") in a bucket. Useful before uploading or granting a prefix.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				bucket: bucketNameSchema,
				prefix: z.string().min(1).max(1024).describe('Folder prefix; a trailing slash is added'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage, bucket, prefix }) =>
			run(() => core.storageObjects.folder(principal, storage, bucket, prefix)),
	);

	tool(
		'create_storage',
		{
			title: 'Create object storage',
			description:
				'Create a managed S3-compatible object storage instance (RustFS). `buckets` creates private buckets right away; pass ' +
				'`project` (with at least one bucket) to attach it read-write in the same call, and `public: true` to serve it at ' +
				`https://<name>--s3.<domain> for browsers or apps on other nodes. ${storageNote}`,
			inputSchema: storageCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith(['storage:create'], (args) => (args.project ? ['project:update'] : [])),
		},
		async (input) =>
			run(() => {
				const view = core.storage.create(principal, input);
				const attached = view.attachments[0];
				const where = `The instance starts on node "${view.nodeName ?? view.nodeId}"; follow it with get_storage.`;
				return {
					storage: view,
					nextSteps: attached
						? [
								`"${attached.projectSlug}" receives ${attached.envNames.join(', ')} at its next activation (a running app restarts on its own).`,
								where,
							]
						: [
								...(view.buckets.length === 0
									? [`Create a bucket with create_bucket({ storage: "${view.name}", name }).`]
									: []),
								`Attach it to an app with attach_storage({ project, storage: "${view.name}" }).`,
								where,
							],
				};
			}),
	);

	tool(
		'create_bucket',
		{
			title: 'Create bucket',
			description:
				'Create a bucket in an object storage instance. Names are 3–63 lowercase letters, digits and single hyphens (no dots). ' +
				'`access: "public-read"` allows unsigned GETs of objects (not listing); the default is private. ' +
				'Grant it to an app with attach_storage, or by changing an existing attachment from the dashboard or CLI.',
			inputSchema: bucketCreateSchema.extend({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage, ...input }) => run(() => ({ bucket: core.storage.createBucket(principal, storage, input) })),
	);

	tool(
		'get_bucket_config',
		{
			title: 'Get bucket configuration',
			description:
				'Read a bucket’s desired configuration and the node’s last convergence report: access, versioning, lifecycle rules, ' +
				'CORS, hard quota and object lock. `configStatus` is pending, converged, error or unsupported.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				bucket: bucketNameSchema,
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage, bucket }) =>
			run(() => ({ config: core.storage.getBucketConfig(principal, storage, bucket) })),
	);

	tool(
		'update_bucket_config',
		{
			title: 'Update bucket configuration',
			description:
				'Change a bucket’s desired versioning, lifecycle, CORS or hard byte quota. Send only the fields that change; the node ' +
				'applies them on its next reconcile and reports configStatus. Object lock is create-only and cannot be changed here. ' +
				'Disabling versioning is refused while object lock is configured. Fields you leave out keep their values, but `lifecycle` and `cors` each replace the whole rule list ([] removes every rule); read them with get_bucket_config first.',
			inputSchema: bucketUpdateSchema.extend({
				storage: z.string().describe('Storage instance name'),
				bucket: bucketNameSchema,
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage, bucket, ...input }) =>
			run(() => ({ config: core.storage.updateBucket(principal, storage, bucket, input) })),
	);

	tool(
		'attach_storage',
		{
			title: 'Attach object storage',
			description:
				`Give a process or container project a scoped key to some buckets of a storage instance. ${storageNote} ` +
				'Omit `grants` to grant read-write on the only bucket (refused when the instance has several). ' +
				'Attaching re-activates (restarts) a running app.',
			inputSchema: storageAttachSchema.extend({
				project: z.string().describe('Project slug'),
				grants: storageAttachSchema.shape.grants
					.optional()
					.describe('Buckets and modes ({ bucket, mode: "read" | "read-write" }); defaults to read-write on the only bucket'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('storage:update', 'project:update'),
		},
		async ({ project, grants, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const resolved = grants ?? defaultStorageGrants(principal, input.storage);
				const result = core.storage.attach(principal, row, { ...input, grants: resolved });
				return {
					...result,
					nextSteps: [
						`Read ${result.attachment.envNames.join(', ')} in the app; they are injected at activation. Use path-style addressing.`,
						...(result.warning ? [result.warning] : []),
					],
				};
			}),
	);

	tool(
		'detach_storage',
		{
			title: 'Detach object storage',
			description:
				"Revoke a project's key to a storage instance. The app restarts without its <PREFIX>_* variables; the buckets and objects are untouched.",
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				storage: z.string().describe('Storage instance name'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('storage:update', 'project:update'),
		},
		async ({ project, storage }) =>
			run(() => {
				core.storage.detach(principal, core.projects.requireRow(principal, project), storage);
				return { ok: true, project, storage };
			}),
	);

	tool(
		'delete_storage',
		{
			title: 'Delete object storage',
			description:
				'Soft-delete an object storage instance: its container and public endpoint stop, the data stays on the node and it can be ' +
				'restored for the trash period (7 days by default). Refused while projects are attached (detach_storage first). Requires confirmation. ' +
				'Permanent deletion is dashboard/CLI only.',
			inputSchema: z.object({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('storage:read', 'storage:delete'),
		},
		async ({ storage }, ctx) => {
			if (era === 'assistant')
				return run(() => {
					const view = core.storage.delete(principal, storage);
					return {
						ok: true,
						storage: view.name,
						restorable: true,
						restoreBefore: view.purgeAt
					};
				});
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting storage "${storage}" needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/storage/${encodeURIComponent(storage)}`,
					),
				};
			const key = `confirm_delete_storage:${storage}`;
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this target) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_storage', storage);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: storage "${storage}" was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				// Fail before prompting when the delete can't succeed (unknown, or still attached).
				let view: StorageView;
				try {
					view = core.storage.get(principal, storage);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (view.attachments.length > 0)
					return {
						isError: true,
						...text(
							`Storage "${storage}" is attached to ${view.attachments.map((item) => item.projectSlug).join(', ')}. ` +
								'Detach it with detach_storage first.',
						),
					};
				const buckets = view.buckets.length === 1 ? '1 bucket' : `${view.buckets.length} buckets`;
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Delete storage "${storage}" (${buckets})? Its container${view.public ? ' and public endpoint' : ''} stop now; ` +
								`the data stays on node "${view.nodeName ?? view.nodeId}" and it can be restored for ${core.policies.get().trashDays} days.`,
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_storage', storage),
				});
			}
			return run(() => {
				const view = core.storage.delete(principal, storage);
				return {
					ok: true,
					storage: view.name,
					restorable: true,
					restoreBefore: view.purgeAt,
					nextSteps: ['A human can restore it from the dashboard or with `yoal storage restore`.'],
				};
			});
		},
	);

	tool(
		'get_storage_logs',
		{
			title: 'Get object storage logs',
			description:
				'Return recent RustFS container log lines for a storage instance (the agent drains the unit journal). ' +
				'Use `after` as a cursor to poll for new lines; `level` and `q` filter server-side.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				after: z.number().int().nonnegative().optional().describe('Return lines after this cursor'),
				limit: z.number().int().min(1).max(2000).default(200),
				level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
				q: z.string().max(200).optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read', 'logs:read'),
		},
		async ({ storage, after, limit, level, q }) =>
			run(() => {
				const view = core.storage.requireRow(principal, storage, { includeDeleted: true });
				return legacyLogRead(principal, { kind: 'storage', id: view.id }, { after, limit, level, q });
			}),
	);

	tool(
		'restart_storage',
		{
			title: 'Restart object storage',
			description:
				'Restart the RustFS container for a storage instance. Buckets, objects and access keys are kept; S3 requests ' +
				'fail briefly while it comes back. Use this after an engine change or when the API is wedged.',
			inputSchema: z.object({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage }) =>
			run(() => {
				const view = core.storage.restart(principal, storage);
				return { ok: true, storage: view.name, status: view.status, message: view.message };
			}),
	);

	// Named keys (plan 04b): metadata only. A key's secret is revealed in the dashboard or with
	// `yoal storage keys reveal`, never over MCP (D67).
	tool(
		'list_storage_keys',
		{
			title: 'List storage keys',
			description:
				'List the named access keys of a storage instance: id, name, access key id, bucket grants, purpose, status ' +
				'(active, expired, revoked), expiry and last use. Never includes secrets. Keys named attachment-<project>-… belong to a ' +
				'project attachment and are revoked with detach_storage.',
			inputSchema: z.object({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('storage:read'),
		},
		async ({ storage }) => run(() => ({ keys: core.storage.listKeys(principal, storage) })),
	);

	tool(
		'create_storage_key',
		{
			title: 'Create storage key',
			description:
				'Create a named access key on a storage instance, scoped to some buckets ({ bucket, mode: "read" | "read-write" }), for a ' +
				'person or an outside service. The node adds the RustFS user on its next round. The secret is not returned: a human ' +
				'reveals it in the dashboard or with `yoal storage keys reveal`. For an app on Yoal use attach_storage instead.',
			inputSchema: storageKeyCreateSchema.extend({ storage: z.string().describe('Storage instance name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage, ...input }) =>
			run(() => ({
				key: core.storage.createKey(principal, storage, input),
				nextSteps: [
					`Reveal the secret in the dashboard (${core.ctx.config.platformOrigin}/storage/${encodeURIComponent(storage)}) or with ` +
						`\`yoal storage keys reveal ${storage} <id>\`.`,
				],
			})),
	);

	tool(
		'revoke_storage_key',
		{
			title: 'Revoke storage key',
			description:
				'Revoke a named storage key: the node removes its RustFS user, so anything still signing with it is refused. ' +
				'Attachment keys are revoked with detach_storage. Requires confirmation.',
			inputSchema: z.object({
				storage: z.string().describe('Storage instance name'),
				keyId: z.string().describe('Key id (stk_…) from list_storage_keys'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('storage:update'),
		},
		async ({ storage, keyId }, ctx) => {
			const revoke = () =>
				run(() => ({
					key: core.storage.revokeKey(principal, storage, keyId),
					nextSteps: ['The node removes the RustFS user on its next round.'],
				}));
			// The dashboard assistant gates destructive tools in the chat UI before they reach here.
			if (era === 'assistant') return revoke();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Revoking storage key ${keyId} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to revoke it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/storage/${encodeURIComponent(storage)}`,
					),
				};
			const target = `${storage}/${keyId}`;
			const key = `confirm_revoke_storage_key:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this target) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'revoke_storage_key', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: storage key ${keyId} was not revoked (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm === true) return revoke();
			// Fail before prompting when the key can't be found.
			let found: StorageKeyView | undefined;
			try {
				found = core.storage.listKeys(principal, storage).find((item) => item.id === keyId);
			} catch (error) {
				return run(() => {
					throw error;
				});
			}
			if (!found) return { isError: true, ...text(`Key ${keyId} was not found on "${storage}".`) };
			if (found.status === 'revoked') return revoke();
			return inputRequired({
				inputRequests: {
					[key]: inputRequired.elicit({
						message: `Revoke storage key "${found.name}" (${found.accessKeyId}) on "${storage}"? Anything still using it is refused.`,
						requestedSchema: schema,
					}),
				},
				requestState: mintConfirmation(principal, 'revoke_storage_key', target),
			});
		},
	);
}
