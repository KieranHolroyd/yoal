import * as z from 'zod';

/**
 * How automatically placed replicas spread (docs/DATABASES.md §18, D256): never two members of a
 * database on one node (`node`, the default) or in one zone (`zone`).
 */
export const databaseReplicaSpreads = ['node', 'zone'] as const;
export type DatabaseReplicaSpread = (typeof databaseReplicaSpreads)[number];

/** Create a managed database replica (C7). */
export const databaseReplicaCreateSchema = z
	.object({
		/**
		 * A node id or name. Omitted: Yoal picks an online data node that does not hold a member of
		 * this database yet, in a new failure domain under `spread`, with room for a full copy.
		 * The primary's own node (read scaling only) is used only when named.
		 */
		node: z.string().trim().min(1).max(100).optional(),
		/** Used only when `node` is omitted. */
		spread: z.enum(databaseReplicaSpreads).optional(),
		mode: z.enum(['async', 'sync']).default('async'),
		/** `system`, `fast`, `bulk` or a disk on that node; omitted keeps the primary's tier (docs/STORAGE.md §2.2). */
		storage: z.string().trim().min(3).max(40).optional(),
	})
	.strict();
export type DatabaseReplicaCreate = z.input<typeof databaseReplicaCreateSchema>;

/**
 * Promote a replica to primary (docs/CLUSTERING.md §9.3). Destructive for the old primary, so the
 * caller must confirm; `acceptDataLoss` is required when the replica is behind the 64 MB / 60 s
 * budget or its last report is stale. Never exposed over MCP.
 */
export const databaseReplicaPromoteSchema = z
	.object({
		confirm: z.literal(true, { message: 'Promotion needs confirm: true.' }),
		acceptDataLoss: z.boolean().default(false),
	})
	.strict();
export type DatabaseReplicaPromote = z.input<typeof databaseReplicaPromoteSchema>;
