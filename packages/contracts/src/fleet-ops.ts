import * as z from 'zod';

/**
 * Safe fleet operations (D450–D455): node taints and placement tolerations, node maintenance
 * mode, the one-click platform rollback and the HA post-apply smoke test. Everything here is
 * additive: a node without taints or maintenance, and a placement without tolerations, behave
 * exactly as before.
 */

// ------------------------------------------------------------------ maintenance (D452)

export const nodeMaintenanceRequestSchema = z
	.object({
		/** Shown on the node's badge and in the audit log. */
		reason: z.string().trim().min(1).max(200),
		/** ISO time the maintenance ends by itself; absent lasts until someone ends it. */
		until: z.string().datetime({ offset: true }).optional(),
	})
	.strict();
export type NodeMaintenanceRequest = z.infer<typeof nodeMaintenanceRequestSchema>;

export interface NodeMaintenanceView {
	reason: string;
	since: string;
	/** null: until someone ends it. */
	until: string | null;
	by: string | null;
}

// ------------------------------------------------------------------ platform rollback (D450)

/**
 * What the rollback does with the control database. `keep` runs the previous release against the
 * current database (fine when the newer migrations only add); `restore` puts back the snapshot the
 * updater took when the current release was activated, losing writes made since.
 */
export const platformRollbackDatabaseModes = ['keep', 'restore'] as const;
export type PlatformRollbackDatabaseMode = (typeof platformRollbackDatabaseModes)[number];

export const platformRollbackRequestSchema = z
	.object({
		/** The release the operator saw on the button; refused if the host's previous release differs. */
		toVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
		database: z.enum(platformRollbackDatabaseModes).default('keep'),
	})
	.strict();
export type PlatformRollbackRequest = z.input<typeof platformRollbackRequestSchema>;

/** Desired state for the control node's agent: hand this rollback to the helper once. */
export const controlRollbackTaskSchema = z.object({
	generation: z.number().int().positive(),
	toVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
	database: z.enum(platformRollbackDatabaseModes),
});
export type ControlRollbackTask = z.infer<typeof controlRollbackTaskSchema>;

/** The agent's report of a rollback it handed over (`started`) or could not (`error`). */
export const controlRollbackResultSchema = z.object({
	generation: z.number().int().positive(),
	started: z.boolean(),
	error: z.string().max(2_000).optional(),
});
export type ControlRollbackResult = z.infer<typeof controlRollbackResultSchema>;

/** Agents that apply `controlRollback` (and helpers that serve `control/rollback`). */
export const CONTROL_ROLLBACK_CAPABILITY = 'control-rollback';

export type PlatformRollbackState = 'requested' | 'started' | 'failed' | 'done' | 'superseded';

export interface PlatformRollbackView {
	id: string;
	generation: number;
	nodeId: string;
	nodeName: string;
	fromVersion: string;
	toVersion: string;
	database: PlatformRollbackDatabaseMode;
	state: PlatformRollbackState;
	error: string | null;
	requestedBy: string | null;
	requestedAt: string;
	updatedAt: string;
	/** The fleet rollout this request paused, if one was running. */
	pausedRolloutId: string | null;
}

// ------------------------------------------------------------------ HA post-apply check (D451)

export type HaVerifyCheckId = 'reconcile' | 'self-update' | 'standby-heartbeat';
export type HaVerifyCheckStatus = 'pending' | 'pass' | 'fail' | 'skip';

export interface HaVerifyCheck {
	id: HaVerifyCheckId;
	title: string;
	status: HaVerifyCheckStatus;
	detail: string;
}

export type HaVerifyState = 'running' | 'passed' | 'failed' | 'reverted';

export interface HaVerifyView {
	id: string;
	/** `flags`: the Turn on step's YOAL_FEATURE_* lines; `profile`: the Apply step's settings. */
	kind: 'flags' | 'profile';
	state: HaVerifyState;
	startedAt: string;
	deadlineAt: string;
	finishedAt: string | null;
	checks: HaVerifyCheck[];
	/** True while a revert is on offer: the run failed and nothing has reverted it yet. */
	canRevert: boolean;
	/** What a revert would change, in words. */
	revertSummary: string;
}

/** How long the smoke test waits before a pending check counts as failed. */
export const HA_VERIFY_DEADLINE_MS = 3 * 60_000;
/** A standby whose last report is older than this is not fresh. */
export const HA_VERIFY_STANDBY_FRESH_MS = 60_000;
