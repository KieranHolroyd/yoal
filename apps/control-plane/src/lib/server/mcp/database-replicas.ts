import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { databaseReplicaCreateSchema, type DatabaseReplicaView } from '@yoal/contracts';
import { core } from '../core';
import {
	requires,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	type McpToolContext,
} from './registry';

/** Read replicas, failover and upgrade plans (docs/CLUSTERING.md §9.2, C7). */
export function registerDatabaseReplicaTools({ tool, principal, era }: McpToolContext): void {
	// --- read replicas (docs/CLUSTERING.md §9.2, C7). Promotion is dashboard/CLI/REST only. ---
	tool(
		'list_database_replicas',
		{
			title: 'List database replicas',
			description:
				'List the streaming read replicas of a Postgres database: node, status (pending, streaming, lagging, stopped, lost, failed), ' +
				'replay LSN, lag in bytes and seconds, and the promotion history. Attached apps get <PREFIX>_READ_URL, _READ_URLS, ' +
				'_READ_HOST and _READ_PORT while a replica they can reach is streaming or lagging; reads may trail the primary by the lag.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) =>
			run(() => ({
				database,
				primaryGeneration: core.databases.get(principal, database).primaryGeneration,
				replicas: core.databaseReplicas.list(principal, database),
				failovers: core.databaseReplicas.failovers(principal, database),
			})),
	);

	// Failover, switchover and moves are read-only here: MCP never changes a database's role or
	// placement (docs/CLUSTERING.md §12.4). Arming, drills, switchover and move are dashboard/CLI/REST.
	tool(
		'get_database_failover',
		{
			title: 'Get database failover',
			description:
				'Read a database\'s failover state (read-only): the automatic-failover policy (mode, whether it is active, the persisted ' +
				'evidence such as the last passed drill, and every reason `auto` would be refused now), its 20 most recent planned ' +
				'switchovers with their outcome, and its newest move to another node. Arming failover, drills, switchover, promotion and ' +
				'moves are not available over MCP: a person does them from the dashboard or `yoal db`.',
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) =>
			run(() => ({
				database,
				failover: core.failoverPolicies.view(principal, database),
				switchovers: core.databaseMembers.switchovers(principal, database),
				latestMove: core.moves.latestForDatabase(principal, database),
			})),
	);

	tool(
		'plan_database_upgrade',
		{
			title: 'Plan database major upgrade',
			description:
				'Plan a PostgreSQL major upgrade (e.g. 17 → 18) without changing anything: the blockers that refuse it now (read replicas, ' +
				'an in-flight backup or restore, status, variant support), warnings (attached projects, extensions), and the dump/restore ' +
				'runbook steps. Yoal never switches a major automatically. To start, a person runs `yoal db upgrade <name> --to <version> ' +
				'--apply`, which queues the pinned pre-upgrade backup. Needs database:update, because planning is an upgrade request.',
			inputSchema: z.object({
				database: z.string().describe('Database name'),
				targetVersion: z.string().min(1).max(16).describe('The PostgreSQL major to move to, e.g. "18"'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, targetVersion }) =>
			run(() => ({ plan: core.databases.upgradeDatabase(principal, database, { targetVersion, apply: false }) })),
	);

	tool(
		'create_database_replica',
		{
			title: 'Add a database replica',
			description:
				'Add an asynchronous streaming read replica of a Postgres database. Omit `node` and Yoal picks an online data node that ' +
				'holds no copy of the database yet (`spread: "zone"` keeps it out of every member\'s zone); name a node to place it yourself ' +
				'(the primary\'s own node adds read capacity only, with no protection from node loss). It reserves the database\'s memory on ' +
				'that node, copies the primary with pg_basebackup on first start, then streams. Attached apps restart once it streams, to ' +
				'pick up <PREFIX>_READ_URL. Synchronous replicas need SYNC_REPLICA and a sync database.',
			inputSchema: databaseReplicaCreateSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:update'),
		},
		async ({ database, ...input }) =>
			run(() => ({
				replica: core.databaseReplicas.add(principal, database, input),
				nextSteps: ['Follow list_database_replicas until the replica is streaming; the first copy takes as long as pg_basebackup needs.'],
			})),
	);

	tool(
		'delete_database_replica',
		{
			title: 'Remove a database replica',
			description:
				'Remove a read replica: it stops, its node deletes its copy of the data and the primary drops its replication slot. ' +
				'The primary and its data are untouched; apps lose <PREFIX>_READ_URL if it was their read target. Requires confirmation.',
			inputSchema: z.object({
				database: z.string().describe('Database name'),
				replica: z.string().describe('Replica id (dbr_…)'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('database:read', 'database:update'),
		},
		async ({ database, replica }, ctx) => {
			const target = `${database}/${replica}`;
			if (era === 'assistant') return run(() => ({ replica: core.databaseReplicas.remove(principal, database, replica) }));
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Removing replica ${replica} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to remove it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/databases/${encodeURIComponent(database)}`,
					),
				};
			const key = `confirm_delete_database_replica:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_database_replica', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: replica ${replica} was not removed (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let found: DatabaseReplicaView | undefined;
				try {
					found = core.databaseReplicas.list(principal, database).find((item) => item.id === replica);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (!found) return { isError: true, ...text(`Database "${database}" has no replica ${replica}.`) };
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Remove the replica of "${database}" on node "${found.nodeName ?? found.nodeId}"? Its copy of the data is ` +
								'deleted from that node; the primary is untouched.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_database_replica', target),
				});
			}
			return run(() => ({ replica: core.databaseReplicas.remove(principal, database, replica) }));
		},
	);
}
