import { lt } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupRuns, deployments, orgQuotas, shareLinks, shareRedemptions } from '@yoal/db';
import { operationLimits } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import {
	AUTO_ROTATION_PURPOSES,
	KEY_ROTATION_INTERVAL_MS,
	signingKeyRotationDecision,
	type SigningKeyRotationAction,
} from './iam/keys.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** Full complete-window ClickHouse rollup on boot and every 6 h (docs/IDLE-COST.md H3). */
export const TELEMETRY_FULL_ROLLUP_INTERVAL_MS = 6 * HOUR_MS;
/** Re-roll the just-closed hour for this long after an hour boundary to catch late spooled batches. */
export const TELEMETRY_LATE_GRACE_MS = 5 * MINUTE_MS;
/** Run the 8-table ClickHouse prune scan every 10 m instead of every 60 s. */
export const TELEMETRY_PRUNE_INTERVAL_MS = 10 * MINUTE_MS;
/** A node back from an offline alert older than this is not announced (see resolveRecoveredNodes). */
const RECOVERY_NOTICE_WINDOW_MS = DAY_MS;
/** How long after a promote the 5xx comparison keeps running (DESIGN §8 "5xx spike after promote"). */
export const PROMOTE_WATCH_MS = 30 * MINUTE_MS;
/** Thresholds: enough traffic to judge, a real error rate, and clearly worse than before. */
export const SPIKE_MIN_REQUESTS = 20;
export const SPIKE_MIN_RATIO = 0.05;
export const SPIKE_FACTOR = 2;
const PARQUET_STATE_KEY = 'telemetry:parquet_exported_day';
/** The last UTC day the IAM rollup and hygiene pass ran (IAM.md §9.5). */
export const IAM_DAILY_STATE_KEY = 'iam:daily_last_run';
/** The last time the monthly signing-key rotation sweep ran (IAM.md I15, §7.3). */
export const IAM_KEYS_ROTATED_STATE_KEY = 'iam:keys_last_rotated_at';

export interface IamKeyRotationAction {
	purpose: string;
	action: Exclude<SigningKeyRotationAction, 'skip'>;
	activeKid: string;
	nextKid: string | null;
	retiredKid: string | null;
}

export interface MaintenanceReport {
	projectsPurged: number;
	uploadsExpired: number;
	nodesOffline: number;
	logsPruned: number;
	alertsFired: string[];
	telemetry?: { rolledUp: number; pruned: { raw: number; hourly: number }; archivedDay?: string };
	/** The daily IAM pass; absent when it already ran today (the marker lives in `alert_state`). */
	iam?: {
		day: string;
		rolledUp: boolean;
		requestsExpired: number;
		reviewsFlagged: number;
		reviewsCompleted: number;
		unusedServiceAccounts: number;
		serviceAccountsDisabled: number;
	};
	/** The monthly signing-key rotation; absent when the marker says it is not due yet. */
	iamKeys?: {
		actions: IamKeyRotationAction[];
	};
	/** Shared certificates (W7); null while `SHARED_CERTIFICATES` is off. */
	certificates?: {
		due: string[];
		renewed: string[];
		expiredLeases: number;
		skipped: string | null;
	} | null;
}

export interface TelemetryMaintenanceState {
	lastFullRollupAt: number;
	lastRolledHour: number;
	lastPruneAt: number;
}

export interface TelemetryMaintenancePlan {
	/** `null` skips `rollupHourly` on this tick; `undefined` rolls the full complete window; a number rolls `[fromMs, now]`. */
	rollupFromMs: number | undefined | null;
	fullRollup: boolean;
	prune: boolean;
	currentHourStart: number;
}

/**
 * Decide what ClickHouse work a 60-second maintenance tick should do (docs/IDLE-COST.md H3).
 *
 * `rollupHourly` only aggregates *closed* hours (`bucket < toStartOfHour(now)`). Re-rolling the
 * entire 48-hour raw retention window every minute wastes ~10–15% of a core on merges. Instead:
 * - On boot and every 6 hours, roll the full complete window as a safety backstop.
 * - When a new hour closes, roll from one hour before the previous rolled hour (clamped to the
 *   complete-hour floor so we never re-roll the shrinking oldest hour).
 * - For 5 minutes after an hour closes, re-roll only that just-closed hour so late agent spools
 *   are folded in.
 * - On the remaining ~55 minutes of each hour, skip the rollup completely.
 * - Run the 8-table prune scan every 10 minutes instead of every minute.
 */
export function planTelemetryMaintenance(
	now: number,
	completeFloorMs: number,
	state: TelemetryMaintenanceState,
): TelemetryMaintenancePlan {
	const currentHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
	const prune = now - state.lastPruneAt >= TELEMETRY_PRUNE_INTERVAL_MS;
	if (now - state.lastFullRollupAt >= TELEMETRY_FULL_ROLLUP_INTERVAL_MS) {
		return { rollupFromMs: undefined, fullRollup: true, prune, currentHourStart };
	}
	if (currentHourStart > state.lastRolledHour) {
		const windowStart = Math.max(completeFloorMs, state.lastRolledHour - HOUR_MS);
		return { rollupFromMs: windowStart, fullRollup: false, prune, currentHourStart };
	}
	if (now - currentHourStart <= TELEMETRY_LATE_GRACE_MS) {
		const windowStart = Math.max(completeFloorMs, currentHourStart - HOUR_MS);
		return { rollupFromMs: windowStart, fullRollup: false, prune, currentHourStart };
	}
	return { rollupFromMs: null, fullRollup: false, prune, currentHourStart };
}

/**
 * The single periodic job (every 60 s): trash purge, expired uploads, offline detection, alerting
 * and telemetry rollups. Keeping it idempotent makes restarts and multiple control planes safe.
 */
export class MaintenanceService {
	/** When each node was first seen heartbeating with Caddy down (it reports itself offline). */
	private readonly caddyDownSince = new Map<string, number>();
	private readonly telemetryState: TelemetryMaintenanceState = {
		lastFullRollupAt: -Infinity,
		lastRolledHour: -Infinity,
		lastPruneAt: -Infinity,
	};

	constructor(private readonly ctx: CoreContext) {}

	async run(): Promise<MaintenanceReport> {
		// Expire scheduler leases from crashed workers; this is the only periodic loop (F4).
		this.ctx.scheduler.tick();
		// Flows (docs/FLOWS.md): resume runs whose process died mid-step, then advance anything due.
		// The control plane also drives flows every few seconds; this sweep is the backstop.
		this.ctx.flows.tick();
		this.ctx.flows.drive({ limit: 200 });
		this.ctx.flows.prune();
		const projectsPurged = await this.ctx.projects.purgeExpired();
		// Deleted orgs past their grace period (docs/ORGANISATIONS.md O9): starts each purge, then
		// finishes it on a later sweep once the nodes have deleted the org's data.
		await this.ctx.orgs.purgeExpired().catch((error: unknown) => console.error('[maintenance] org purge:', error));
		// Trashed databases past their window are handed to their node, which deletes the data (D59).
		this.ctx.databases.requestExpiredPurges();
		this.ctx.databases.tickBackups();
		this.ctx.databases.tickPitr();
		// Scheduled restore checks (D414): restore the newest backup into a scratch copy, check, purge.
		try {
			this.ctx.backupVerify.tick();
		} catch (error) {
			console.error('[maintenance] backup verification:', error);
		}
		// Database moves (D97) run as flows; this adopts moves from before flows and times out
		// steps whose node never answered.
		this.ctx.moves.tick();
		// Abandon a replica promotion whose fence the old primary's node never confirmed (C7).
		this.ctx.databaseReplicas.tick();
		// W10: a sync-set change that timed out, and a sync database whose standby went away.
		await this.ctx.databaseMembers.tick().catch((error: unknown) => console.error('[maintenance] database durability:', error));
		// Failover drills (D306): the 5 s tick advances probes and counts; this is the backstop.
		await this.ctx.failoverPolicies.tickDrills().catch((error: unknown) => console.error('[maintenance] failover drills:', error));
		this.ctx.databaseStudio.tick();
		// Public database access (D241): record expiries the agents already enforced, free purged ports.
		try {
			this.ctx.databasePublicAccess.sweep();
		} catch (error) {
			console.error('[maintenance] public database access:', error);
		}
		// Cloud shells (D236): stop idle and over-long shells and revoke their CLI keys.
		try {
			this.ctx.cloudShells.sweep();
		} catch (error) {
			console.error('[maintenance] cloud shells:', error);
		}
		// HA roles (D444): a control-plane or database primary that moved since the last sweep is
		// recorded as a platform activity and marked on the topology and fleet pages. Never throws.
		this.ctx.haRoles?.track();
		// Fleet node updates (CLUSTERING §3.11): start the automatic rollout after the control plane
		// updated itself, and fail a rollout whose flow is gone.
		try {
			this.ctx.nodeRollouts.tick();
		} catch (error) {
			console.error('[maintenance] node rollouts:', error);
		}
		await this.ctx.databases.pruneBackups();
		this.ctx.storage.requestExpiredPurges();
		// Replication rules from before migration 0059 get their scoped key (OBJECT-STORAGE.md §12).
		this.ctx.storageReplication.backfillKeys();
		this.ctx.brokers.requestExpiredPurges();
		this.ctx.ai.requestExpiredPurges();
		this.ctx.ai.gateway.reapIdleServers();
		this.ctx.ai.rehomeServers();
		this.ctx.kubernetes.requestExpiredPurges();
		// Kubernetes (docs/KUBERNETES.md K14, K15, K17, K23): snapshots, rollouts and HA steps, log retention.
		await this.ctx.kubernetes.backupTick().catch((error: unknown) => console.error('[maintenance] kubernetes backups:', error));
		this.ctx.kubernetes.rolloutTick();
		this.ctx.kubernetes.pruneLogs();
		// App volumes: trash purge, snapshot/restore timeouts, snapshots of purged volumes (VOLUMES.md).
		await this.ctx.appVolumes.lifecycle.tick().catch((error: unknown) => console.error('[maintenance] app volumes:', error));
		// Pipelines: lapsed leases, `schedule:` triggers, expired artifacts and caches (docs/PIPELINES.md).
		this.ctx.pipelines.tickSchedules();
		await this.ctx.pipelines.engine.prune().catch((error: unknown) => console.error('[maintenance] pipelines:', error));
		// Event deliveries nobody could publish for a day fail; old history goes (D122).
		this.ctx.events.sweep();
		// The notification centre: fail activities whose source went quiet, apply retention (docs/NOTIFICATIONS.md §7).
		this.ctx.inbox?.sweep();
		// Held quiet-hours email and daily digests (D437).
		await this.ctx.inbox?.notifications.digestTick().catch((error: unknown) => console.error('[maintenance] notification digests:', error));
		// Queue and function tools: fail tasks no node ran, drop results after an hour (D124).
		this.ctx.nodeTasks.sweep();
		// Jobs (plan 09): fire due crons (the control plane also ticks every 10 s), then fail runs no
		// node picked up or reported and trim each job to its newest runs.
		this.ctx.jobs.scheduleDue();
		this.ctx.jobs.sweep();
		// Cron (docs/CRON.md): the control plane ticks every 5 s; this sweep is the backstop, then
		// fails runs nobody started and trims each schedule's history to its newest 100 runs.
		this.ctx.cron.tick();
		this.ctx.cron.sweep();
		// Email: expire the outbox, trim the 30-day message log, re-check domains daily (docs/EMAIL.md).
		await this.ctx.email.sweep().catch(() => undefined);
		// Custom domains: re-check pending (and failed) ones so they verify, fail or recover unattended.
		await this.ctx.domains.recheckDue().catch(() => undefined);
		// Cheap, certain cleanup runs every sweep; prune is the on-demand deep backstop.
		this.cleanupRows();
		// Registry repository sizes for usage and the push quota; throttled to hourly inside.
		void this.ctx.registry.sampleUsage().catch((error: unknown) => console.warn('[registry] usage sample failed:', error));
		// Page openings counted since the last sweep, in one transaction (D527). Nothing when idle.
		try {
			this.ctx.pageOpenings.flush();
			this.ctx.pageOpenings.prune();
		} catch (error) {
			console.error('[maintenance] page openings:', error);
		}
		// Opt-in anonymous usage ping (D211): one a day at most, and a settings read when off.
		void this.ctx.usageAnalytics.tick().catch((error: unknown) => console.warn('[usage] ping failed:', error));
		// Signing keys reach zot once it runs (G5); retried until they land.
		void this.ctx.registry.syncTrustKeys().catch(() => undefined);
		this.ctx.releases.gcSnapshots(operationLimits.pruneGraceMs);
		this.ctx.operations.expireAndPrune();
		// Rename redirects older than 30 days release their slug (DESIGN §5.1).
		this.ctx.projects.pruneExpiredRedirects();
		const uploadsExpired = this.ctx.uploads.expireStale();
		const logsPruned = this.ctx.logs.prune(this.ctx.now());
		// Quota notices for bursts that stopped before their minute was up (docs/LOGS.md §10.2).
		this.ctx.logGuard.flushNotices(this.ctx.now());
		// Server errors: 30 days of events and hourly counts, 90 days of quiet issues (D171).
		this.ctx.serverErrors.prune(this.ctx.now());
		this.ctx.ai.work.prune();
		this.ctx.appErrors.prune(this.ctx.now());
		// Server resource history: 48 h of minutes, 90 days of hours (D518).
		this.ctx.nodeResources.prune(this.ctx.now());
		const stale = this.ctx.nodes.markStale();
		// Replica copies on a lost or draining node are moved by the failover controller's own loop
		// (FailoverService.tick, every few seconds under its lease), not by this sweep.
		const alertsFired: string[] = [];

		// Evaluate every unhealthy node on every sweep, not only at the moment it flips offline
		// (that happens at ~30 s, before the 2-minute threshold). The notifier's cooldown keeps a
		// long outage from paging every minute.
		const now = this.ctx.now();
		const unhealthy = this.ctx.nodes.unhealthy();
		const caddyDown = new Set<string>();
		for (const node of unhealthy) {
			let offlineForMs = node.offlineForMs;
			if (node.reason === 'caddy_down') {
				caddyDown.add(node.nodeId);
				const since = this.caddyDownSince.get(node.nodeId) ?? now;
				this.caddyDownSince.set(node.nodeId, since);
				offlineForMs = now - since;
			}
			if (offlineForMs === null || offlineForMs < this.ctx.policies.nodeAlertMs()) continue;
			const key = `node_offline:${node.nodeId}`;
			alertsFired.push(key);
			// A drill pages like the real thing (the alert path is part of what it tests), but says so.
			const drill = this.ctx.nodeDrills?.isRunningOn(node.nodeId) ? ' This is a disaster drill (System → High availability); it comes back by itself.' : '';
			await this.notify({
				key,
				title: 'Node offline',
				detail:
					(node.reason === 'no_heartbeat'
						? `Node ${node.name} (${node.nodeId}) has not sent a heartbeat for ${Math.round(offlineForMs / 1000)}s.`
						: `Node ${node.name} (${node.nodeId}) reports its proxy (Caddy) unreachable for ${Math.round(offlineForMs / 1000)}s.`) + drill,
				severity: 'critical',
			});
		}
		for (const nodeId of this.caddyDownSince.keys())
			if (!caddyDown.has(nodeId)) this.caddyDownSince.delete(nodeId);
		await this.resolveRecoveredNodes(new Set(unhealthy.map((node) => node.nodeId)));

		// Disk pressure and certificate expiry come from the stats each agent reports in heartbeats.
		const nodesWithStats = this.ctx.sqlite
			.query<{ id: string; name: string; stats_json: string | null }, []>('SELECT id, name, stats_json FROM nodes')
			.all();
		for (const node of nodesWithStats) {
			if (!node.stats_json) continue;
			try {
				const stats = JSON.parse(node.stats_json) as {
					diskUsedBytes?: number;
					diskTotalBytes?: number;
					certs?: Array<{ host?: unknown; notAfter?: unknown }>;
				};
				alertsFired.push(...(await this.certAlerts(node, stats.certs)));
				if (stats.diskUsedBytes && stats.diskTotalBytes) {
					const used = stats.diskUsedBytes / stats.diskTotalBytes;
					if (used * 100 > this.ctx.policies.get().diskAlertPercent) {
						const key = `disk:${node.id}`;
						alertsFired.push(key);
						await this.notify({
							key,
							title: `Disk usage above ${this.ctx.policies.get().diskAlertPercent}%`,
							detail: `Node ${node.id} is at ${(used * 100).toFixed(1)}% disk usage.`,
							severity: 'warning',
						});
					}
				}
			} catch {
				/* ignore malformed stats */
			}
		}

		alertsFired.push(...(await this.databaseAlerts()));
		alertsFired.push(...(await this.storageAlerts()));
		alertsFired.push(...(await this.brokerAlerts()));
		alertsFired.push(...(await this.cronAlerts()));
		alertsFired.push(...(await this.kubernetesAlerts()));
		alertsFired.push(...(await this.appVolumeAlerts()));
		alertsFired.push(...(await this.quotaAlerts()));
		// W15: effective-vs-declared HA levels and firing SLO burn alerts (flag-gated SLOs), then a
		// registered external prober's health. Both are no-ops with their flags off.
		try {
			alertsFired.push(...(await this.ctx.slos.sweep()));
		} catch (error) {
			console.error('[maintenance] SLO sweep:', error);
		}
		try {
			alertsFired.push(...(await this.ctx.externalProber.sweep()));
		} catch (error) {
			console.error('[maintenance] external prober sweep:', error);
		}
		// Daily trend points are idempotent: after the first sweep of a UTC day this is a no-op.
		await this.ctx.usage.captureSnapshots();
		// IAM rollup, request expiry, overdue reviews and service-account hygiene, once per UTC day.
		const iam = await this.iamDaily();
		// Signing keys are rotated monthly; the marker in `alert_state` gates the sweep.
		const iamKeys = await this.iamKeyRotation();

		alertsFired.push(...(await this.promoteSpikeAlerts()));

		// Shared certificates (HA-PLAN H20, W7): expire leases, alert on brought certificates at
		// 30/14/3 days, and let the issuer renew what is due. Both calls are no-ops with the flag off.
		const certificates = this.ctx.certificates.sweep();
		for (const alert of certificates.alerts) {
			alertsFired.push(alert.key);
			await this.notify(alert);
		}
		let certificateRenewal: MaintenanceReport['certificates'] = certificates.skipped
			? null
			: { due: certificates.due, renewed: [], expiredLeases: certificates.expiredLeases.length, skipped: null };
		// A flag-on fleet with no rows yet has nothing for the sweep to renew; seed the wanted hosts.
		const wanted = this.ctx.certificates.bootstrap();
		if (certificates.due.length > 0 || wanted.length > 0) {
			const renewal = await this.ctx.certificates.renewDue().catch((error: unknown) => {
				console.error('[maintenance] certificate renewal failed:', error);
				return null;
			});
			if (renewal?.errors.length)
				console.error('[maintenance] certificate renewal errors:', renewal.errors);
			if (renewal) alertsFired.push(...(await this.certificateIssueAlerts(renewal)));
			certificateRenewal = {
				due: [...new Set([...certificates.due, ...wanted])].sort(),
				renewed: renewal?.renewed ?? [],
				expiredLeases: certificates.expiredLeases.length,
				skipped: renewal?.skipped ?? null,
			};
		}

		let telemetry: MaintenanceReport['telemetry'];
		if (this.ctx.telemetry && (await this.ctx.telemetry.ready())) {
			try {
				const now = this.ctx.now();
				const plan = planTelemetryMaintenance(
					now,
					this.ctx.telemetry.completeRollupFloor(now),
					this.telemetryState,
				);
				let rolledUp = 0;
				if (plan.rollupFromMs !== null) {
					rolledUp = await this.ctx.telemetry.rollupHourly(plan.rollupFromMs, now);
					this.telemetryState.lastRolledHour = plan.currentHourStart;
					if (plan.fullRollup) this.telemetryState.lastFullRollupAt = now;
				}
				const archivedDay = await this.archiveTelemetry();
				let pruned = { raw: 0, hourly: 0 };
				if (plan.prune) {
					pruned = await this.ctx.telemetry.prune();
					this.telemetryState.lastPruneAt = now;
				}
				telemetry = { rolledUp, pruned, ...(archivedDay ? { archivedDay } : {}) };
			} catch (error) {
				console.error('[maintenance] telemetry failed:', error);
			}
		}

		// Log search-index retention and the Parquet archive (docs/LOGS.md §10.1): once per UTC day
		// each, fail-open, retried on the next sweep.
		try {
			await this.ctx.logRetention.pruneSearchIndex();
			await this.ctx.logArchive.tick();
		} catch (error) {
			console.error('[maintenance] log retention/archive failed:', error);
		}

		return {
			projectsPurged,
			uploadsExpired,
			nodesOffline: stale.length,
			logsPruned,
			alertsFired,
			telemetry,
			iam,
			iamKeys,
			certificates: certificateRenewal,
		};
	}

	/**
	 * The daily IAM pass (IAM.md §9.4–§9.5): roll permission usage from audit, expire requests past
	 * 24 hours, complete reviews past their deadline with the campaign default, and flag (and, when
	 * policy allows it, disable) service accounts unused for 90 days.
	 *
	 * A marker in `alert_state` makes this run once per UTC day even across restarts. The rollup is
	 * idempotent, but skipping it avoids a full audit scan on every 60-second sweep. Other tasks are
	 * idempotent too, so a failure in one is logged and retried tomorrow; the marker is only written
	 * after the rollup succeeds, so a transient database error retries on the next sweep.
	 */
	private async iamDaily(): Promise<MaintenanceReport['iam'] | undefined> {
		const now = this.ctx.now();
		const day = new Date(Math.floor(now / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
		const done = this.ctx.sqlite
			.query<{ last_value: string | null }, [string]>('SELECT last_value FROM alert_state WHERE key = ?')
			.get(IAM_DAILY_STATE_KEY);
		if (done?.last_value === day) return undefined;

		let rolledUp = false;
		try {
			this.ctx.governance.rollupUsage();
			rolledUp = true;
		} catch (error) {
			console.error('[maintenance] IAM usage rollup failed:', error);
			return undefined;
		}

		let requestsExpired = 0;
		try {
			requestsExpired = this.ctx.governance.expireStaleRequests(now);
		} catch (error) {
			console.error('[maintenance] access request expiry failed:', error);
		}

		let reviewsFlagged = 0;
		let reviewsCompleted = 0;
		try {
			const swept = this.ctx.governance.sweepOverdueReviews(now);
			reviewsFlagged = swept.flagged;
			reviewsCompleted = swept.completed;
		} catch (error) {
			console.error('[maintenance] access review sweep failed:', error);
		}

		let unusedServiceAccounts = 0;
		let serviceAccountsDisabled = 0;
		try {
			const orgs = this.ctx.sqlite
				.query<{ org_id: string }, []>('SELECT DISTINCT org_id FROM service_accounts')
				.all();
			for (const { org_id } of orgs) {
				const policy = this.ctx.authPolicy.forOrg(org_id);
				const swept = this.ctx.serviceAccounts.sweepUnused(org_id, {
					now,
					autoDisable: policy.autoDisableUnusedServiceAccounts,
				});
				unusedServiceAccounts += swept.unused.length;
				serviceAccountsDisabled += swept.autoDisabled.length;
			}
		} catch (error) {
			console.error('[maintenance] service-account hygiene failed:', error);
		}

		this.ctx.sqlite.run(
			'INSERT INTO alert_state (key, last_fired_at, last_value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET last_fired_at = excluded.last_fired_at, last_value = excluded.last_value',
			[IAM_DAILY_STATE_KEY, now, day],
		);

		return {
			day,
			rolledUp,
			requestsExpired,
			reviewsFlagged,
			reviewsCompleted,
			unusedServiceAccounts,
			serviceAccountsDisabled,
		};
	}

	/**
	 * The monthly signing-key rotation sweep (IAM.md I15, §7.3). Every automatic purpose keeps an
	 * active key; when the active key reaches its interval a `next` key is published, and it is
	 * promoted only after it has been public for the overlap. `pool:<id>` rings are managed with
	 * their pool and never appear in {@link AUTO_ROTATION_PURPOSES}.
	 *
	 * `iam:keys_last_rotated_at` records the last sweep that changed a ring, so the 60-second loop
	 * does not re-evaluate a fresh rotation. If nothing was due, the marker is left alone and the
	 * next sweep checks again; a failed purpose does not advance it either, so it retries.
	 */
	private async iamKeyRotation(): Promise<MaintenanceReport['iamKeys'] | undefined> {
		const now = this.ctx.now();
		const marker = this.ctx.sqlite
			.query<{ last_value: string | null }, [string]>(
				'SELECT last_value FROM alert_state WHERE key = ?',
			)
			.get(IAM_KEYS_ROTATED_STATE_KEY);
		const lastAt = marker?.last_value ? Number(marker.last_value) : null;
		if (lastAt !== null && Number.isFinite(lastAt) && now - lastAt < KEY_ROTATION_INTERVAL_MS)
			return undefined;

		const actions: IamKeyRotationAction[] = [];
		let failed = false;
		for (const purpose of AUTO_ROTATION_PURPOSES) {
			const decision = signingKeyRotationDecision({
				...this.ctx.signingKeys.rotationState(purpose),
				now,
			});
			try {
				if (decision.action === 'ensure') {
					const active = this.ctx.signingKeys.ensureSync(purpose);
					actions.push({
						purpose,
						action: 'ensure',
						activeKid: active.kid,
						nextKid: null,
						retiredKid: null,
					});
				} else if (decision.action === 'publish-next' || decision.action === 'promote') {
					const result = await this.ctx.signingKeys.rotate(purpose);
					actions.push({
						purpose,
						action: decision.action,
						activeKid: result.active.kid,
						nextKid: result.next?.kid ?? null,
						retiredKid: result.retiredKid,
					});
				}
			} catch (error) {
				failed = true;
				console.error(`[maintenance] signing-key rotation for ${purpose} failed:`, error);
			}
		}

		if (actions.length === 0 || failed) return actions.length === 0 ? undefined : { actions };
		this.ctx.sqlite.run(
			'INSERT INTO alert_state (key, last_fired_at, last_value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET last_fired_at = excluded.last_fired_at, last_value = excluded.last_value',
			[IAM_KEYS_ROTATED_STATE_KEY, now, String(now)],
		);
		return { actions };
	}

	/**
	 * Archive yesterday's 1-minute telemetry as day-partitioned Parquet in the object store
	 * (DESIGN §8), once per UTC day. The day is still entirely within the 48 h raw window.
	 */
	private async archiveTelemetry(): Promise<string | undefined> {
		const telemetry = this.ctx.telemetry;
		if (!telemetry || !(await telemetry.ready()) || !telemetry.archiveEnabled) return undefined;
		const todayStart = Math.floor(this.ctx.now() / DAY_MS) * DAY_MS;
		const day = new Date(todayStart - DAY_MS).toISOString().slice(0, 10);
		const done = this.ctx.sqlite
			.query<{ last_value: string | null }, [string]>('SELECT last_value FROM alert_state WHERE key = ?')
			.get(PARQUET_STATE_KEY);
		if (done?.last_value === day) return undefined;

		const dir = await mkdtemp(join(tmpdir(), 'yoal-parquet-'));
		const errorBefore = telemetry.error;
		try {
			await telemetry.exportParquet({ from: todayStart - DAY_MS, to: todayStart, dir: join(dir, 'out') });
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
		// exportParquet is fail-open; a new error means the archive did not land, so retry later.
		if (telemetry.error !== errorBefore) return undefined;
		this.ctx.sqlite.run(
			'INSERT INTO alert_state (key, last_fired_at, last_value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET last_fired_at = excluded.last_fired_at, last_value = excluded.last_value',
			[PARQUET_STATE_KEY, this.ctx.now(), day],
		);
		return day;
	}

	/**
	 * One alert per certificate (host + expiry) when it is under 14 days from expiry, and a second,
	 * critical one under 3 days. Keying on `notAfter` means a renewed certificate alerts afresh
	 * next cycle, while a stuck one doesn't page every 30 minutes.
	 */
	private async certAlerts(node: { id: string; name: string }, certs: unknown): Promise<string[]> {
		if (!Array.isArray(certs)) return [];
		const fired: string[] = [];
		const now = this.ctx.now();
		for (const cert of certs as Array<{ host?: unknown; notAfter?: unknown }>) {
			if (typeof cert?.host !== 'string' || typeof cert.notAfter !== 'string') continue;
			const notAfter = Date.parse(cert.notAfter);
			if (!Number.isFinite(notAfter)) continue;
			const remaining = notAfter - now;
			if (remaining >= this.ctx.policies.certWarnMs()) continue;
			const critical = remaining < this.ctx.policies.certCriticalMs();
			const key = `cert:${critical ? 'critical' : 'warning'}:${cert.host}:${cert.notAfter}`;
			if (this.alertSeen(key)) continue;
			const days = remaining / DAY_MS;
			fired.push(key);
			await this.notify({
				key,
				title: remaining <= 0 ? 'TLS certificate expired' : 'TLS certificate expiring',
				detail:
					remaining <= 0
						? `The certificate for ${cert.host} on node ${node.name} expired at ${cert.notAfter}. Check the Cloudflare DNS-01 token and Caddy logs.`
						: `The certificate for ${cert.host} on node ${node.name} expires in ${days.toFixed(1)} days (${cert.notAfter}). Caddy normally renews ~30 days ahead; check the Cloudflare DNS-01 token and Caddy logs.`,
				severity: critical ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/**
	 * For deployments promoted in the last 30 minutes, compare the production host's 5xx ratio since
	 * the promote with an equally long window before it. Fires once per deployment. Fail-open: no
	 * telemetry, no alert.
	 */
	private async promoteSpikeAlerts(): Promise<string[]> {
		const telemetry = this.ctx.telemetry;
		if (!telemetry || !(await telemetry.ready())) return [];
		const now = this.ctx.now();
		const fired: string[] = [];
		for (const deployment of this.ctx.deployments.recentlyPromoted(now - PROMOTE_WATCH_MS)) {
			const key = `promote_5xx:${deployment.id}`;
			if (this.alertSeen(key)) continue;
			const host = `${deployment.slug}.${this.ctx.config.contentDomain}`;
			const promoteMinute = Math.floor(deployment.promoted_at / MINUTE_MS) * MINUTE_MS;
			const windowMs = Math.max(MINUTE_MS, Math.floor(now / MINUTE_MS) * MINUTE_MS - promoteMinute + MINUTE_MS);
			try {
				const after = await this.windowTotals(host, promoteMinute, now);
				const before = await this.windowTotals(host, promoteMinute - windowMs, promoteMinute - 1);
				const spike = isPromoteSpike(before, after);
				if (!spike) continue;
				fired.push(key);
				const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
				await this.notify({
					key,
					title: '5xx spike after promote',
					detail:
						`${deployment.slug}: ${pct(spike.afterRatio)} of ${after.requests} requests returned 5xx since deployment ` +
						`${deployment.short_id} was promoted (before: ${before.requests ? pct(spike.beforeRatio) : 'no traffic'}). ` +
						`Consider \`yoal rollback ${deployment.slug}\` or the rollback tool.`,
					severity: 'critical',
				});
			} catch (error) {
				console.error('[maintenance] 5xx check failed:', error);
			}
		}
		return fired;
	}

	private async windowTotals(host: string, from: number, to: number): Promise<{ requests: number; status5xx: number }> {
		const points = await this.ctx.telemetry!.query({ host, from, to, interval: '1m' });
		return points.reduce(
			(sum, point) => ({ requests: sum.requests + point.requests, status5xx: sum.status5xx + point.status5xx }),
			{ requests: 0, status5xx: 0 },
		);
	}

	private alertSeen(key: string): boolean {
		return Boolean(
			this.ctx.sqlite.query<{ key: string }, [string]>('SELECT key FROM alert_state WHERE key = ?').get(key),
		);
	}

	/** Record the monthly restore drill outcome; a failure must alert (DESIGN §10). */
	recordBackupRun(kind: 'backup' | 'restore-drill', status: 'running' | 'ok' | 'failed', detail?: string): string {
		const id = `bkr_${crypto.randomUUID().replace(/-/g, '')}`;
		this.ctx.db.insert(backupRuns).values({ id, kind, status, detail: detail ?? null }).run();
		if (status === 'failed')
			void this.notify({
				key: `backup:${kind}`,
				title: `${kind} failed`,
				detail: detail ?? 'No detail provided.',
				severity: 'critical',
			});
		return id;
	}

	/** Delete old soft-deleted deployments and orphaned rows. */
	cleanupRows(): void {
		const cutoff = this.ctx.now() - this.ctx.policies.deletedHistoryMs();
		this.ctx.db.delete(deployments).where(lt(deployments.deletedAt, cutoff)).run();
		// Registry pins of deployments that are gone stop protecting their digest (R11).
		void this.ctx.registry.sweepPins().catch((error) => console.warn('[registry] pin sweep failed:', error));
		this.ctx.db.delete(shareRedemptions).where(lt(shareRedemptions.expiresAt, cutoff)).run();
		this.ctx.db.delete(shareLinks).where(lt(shareLinks.revokedAt, cutoff)).run();
		// Password lockout rows for addresses that stopped failing (incl. unknown ones) (bug #47).
		this.ctx.userPoolEngine.pruneLockouts();
		// Pool sign-in rows past expiry are already rejected by every lookup, so they only grow the
		// database. Keep them one day past expiry, then drop them (O017). Invites are not pruned: the
		// pool's invite list shows expired and used invites.
		const expired = this.ctx.now() - DAY_MS;
		for (const table of ['user_pool_sessions', 'user_pool_codes', 'user_pool_email_tokens'])
			this.ctx.sqlite.run(`DELETE FROM ${table} WHERE expires_at < ?`, [expired]);
	}

	/** Managed databases near their storage budget or connection limit (D57). */
	private async databaseAlerts(): Promise<string[]> {
		const fired: string[] = [];
		const policies = this.ctx.policies.get();
		for (const { row, ratio } of this.ctx.databases.alertCandidates(policies.databaseStorageAlertPercent / 100)) {
			const key = `database_storage:${row.id}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Database storage above ${policies.databaseStorageAlertPercent}%`,
				detail: `Database ${row.name} uses ${(ratio * 100).toFixed(1)}% of its ${row.storageMb} MB storage budget.`,
				severity: ratio >= 0.95 ? 'critical' : 'warning',
			});
		}
		if (!this.ctx.telemetry || !(await this.ctx.telemetry.ready())) return fired;
		const samples = await this.ctx.telemetry.latestDatabaseMetrics(this.ctx.now() - 5 * 60_000);
		for (const sample of samples) {
			if (!sample.up || sample.maxConnections <= 0) continue;
			const ratio = sample.connectionsTotal / sample.maxConnections;
			if (ratio * 100 < policies.databaseConnectionsAlertPercent) continue;
			const key = `database_connections:${sample.databaseId}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Database connections above ${policies.databaseConnectionsAlertPercent}%`,
				detail: `Database ${sample.databaseId} has ${sample.connectionsTotal} of ${sample.maxConnections} connections in use.`,
				severity: 'warning',
			});
		}
		for (const sample of samples) {
			if (!sample.up || !sample.poolerUp || sample.poolSaturation * 100 < policies.poolSaturationAlertPercent) continue;
			const key = `database_pool_saturation:${sample.databaseId}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Database pool above ${policies.poolSaturationAlertPercent}% saturation`,
				detail: `Database ${sample.databaseId}'s PgBouncer pool is ${(sample.poolSaturation * 100).toFixed(1)}% full (${sample.poolActive} active, ${sample.poolWaiting} waiting). Use the direct URL or raise the pool size.`,
				severity: sample.poolSaturation >= 0.95 ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/** Managed object storage near its storage budget (S7). */
	private async storageAlerts(): Promise<string[]> {
		const fired: string[] = [];
		const percent = this.ctx.policies.get().storageAlertPercent;
		for (const { row, ratio } of this.ctx.storage.alertCandidates(percent / 100)) {
			const key = `storage_usage:${row.id}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Object storage above ${percent}%`,
				detail: `Storage ${row.name} uses ${(ratio * 100).toFixed(1)}% of its ${row.storageMb} MB budget.`,
				severity: ratio >= 0.95 ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/** Managed Kubernetes (docs/KUBERNETES.md §9.3): unhealthy clusters, failing snapshots, rollbacks, end of support. */
	private async kubernetesAlerts(): Promise<string[]> {
		const fired: string[] = [];
		this.ctx.kubernetes.alertTick();
		for (const alert of this.ctx.kubernetes.alertCandidates()) {
			fired.push(alert.key);
			await this.notify(alert);
		}
		return fired;
	}

	/** Queue brokers near their message store budget (D123); a full JetStream store refuses publishes. */
	private async brokerAlerts(): Promise<string[]> {
		const fired: string[] = [];
		const percent = this.ctx.policies.get().brokerStoreAlertPercent;
		for (const { row, ratio } of this.ctx.brokers.alertCandidates(percent / 100)) {
			const key = `broker_store:${row.id}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Queue broker store above ${percent}%`,
				detail: `Broker ${row.name} uses ${(ratio * 100).toFixed(1)}% of its ${row.storageMb} MB message store. When it is full, publishes are refused: drain or purge streams, or raise the store size.`,
				severity: ratio >= 0.95 ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/** Cron schedules whose occurrences keep failing, retries included (docs/CRON.md §6, D289). */
	private async cronAlerts(): Promise<string[]> {
		const fired: string[] = [];
		const threshold = this.ctx.policies.get().cronFailingAlertRuns;
		for (const schedule of this.ctx.cron.failing(threshold)) {
			const key = `cron_failing:${schedule.id}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Cron schedule ${schedule.name} is failing`,
				detail: `${schedule.name} has failed ${schedule.consecutiveFailures} times in a row (org ${schedule.orgId}).${schedule.lastError ? ` Last error: ${schedule.lastError.slice(0, 300)}` : ''} Check its run history under Cron, or pause it.`,
				severity: schedule.consecutiveFailures >= threshold * 3 ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/** App volumes near their quota (docs/VOLUMES.md); routed with the object-storage usage kind. */
	private async appVolumeAlerts(): Promise<string[]> {
		const fired: string[] = [];
		const percent = this.ctx.policies.get().storageAlertPercent;
		for (const { row, ratio } of this.ctx.appVolumes.lifecycle.alertCandidates(percent / 100)) {
			const key = `storage_usage:${row.id}`;
			fired.push(key);
			await this.notify({
				key,
				title: `App volume above ${percent}%`,
				detail: `Volume ${row.name} (project ${row.projectId}) uses ${(ratio * 100).toFixed(1)}% of its ${row.sizeMb} MB quota. The quota is a reservation, not a filesystem limit, so the disk it shares can fill: delete data or grow the volume.`,
				severity: ratio >= 0.95 ? 'critical' : 'warning',
			});
		}
		return fired;
	}

	/**
	 * Org quota warnings at 80% and 95% (plan 16). Quotas are a warning, never a page: a breach
	 * limits new resources but does not take a running workload down. The alert key includes the
	 * UTC day and the threshold, so each threshold fires once per day rather than every sweep.
	 */
	private async quotaAlerts(): Promise<string[]> {
		const rows = this.ctx.db.select().from(orgQuotas).all();
		if (rows.length === 0) return [];
		const day = new Date(this.ctx.now()).toISOString().slice(0, 10);
		const fired: string[] = [];
		for (const row of rows) {
			let view;
			try {
				view = await this.ctx.usage.orgUsage(row.orgId);
			} catch (error) {
				console.error(`[maintenance] usage for ${row.orgId} failed:`, error);
				continue;
			}
			for (const [metric, value] of Object.entries(view.metrics)) {
				if (value.limit < 0 || value.percent === null || value.percent < 80) continue;
				const threshold = value.percent >= 95 ? 95 : 80;
				const key = `quota:${row.orgId}:${metric}:${threshold}:${day}`;
				if (this.alertSeen(key)) continue;
				fired.push(key);
				await this.notify({
					key,
					title: `Quota ${threshold}%: ${metric}`,
					detail:
						`Org ${row.orgId} uses ${quotaValue(value.used, value.unit)} of its ` +
						`${quotaValue(value.limit, value.unit)} ${metric} quota (${value.percent}%). ` +
						'New resources may be refused; raise the quota or delete unused resources.',
					severity: 'warning',
				});
			}
		}
		return fired;
	}

	/**
	 * A certificate the issuer cannot get (a DNS token without the zone, CAA, rate limits) alerts
	 * under the `cert` kind instead of only reaching the journal, and resolves once it is issued.
	 */
	async certificateIssueAlerts(renewal: { renewed: string[]; errors: Array<{ host: string; error: string }> }): Promise<string[]> {
		const fired: string[] = [];
		for (const { host, error } of renewal.errors) {
			const key = `cert:issue:${host}`;
			fired.push(key);
			await this.notify({
				key,
				title: `Certificate for ${host} cannot be issued`,
				detail: `${certificateIssueReason(error)} Names it covers get TLS errors until it is issued.`,
				severity: 'critical',
			});
		}
		for (const host of renewal.renewed) {
			const key = `cert:issue:${host}`;
			if (!this.ctx.sqlite.query<{ key: string }, [string]>('SELECT key FROM alert_state WHERE key = ?').get(key)) continue;
			this.ctx.sqlite.run('DELETE FROM alert_state WHERE key = ?', [key]);
			await this.ctx.alerts.deliverSystem({
				key,
				title: `Certificate for ${host} issued`,
				detail: 'The certificate was issued after earlier failures.',
				severity: 'info',
				status: 'resolved',
			});
		}
		return fired;
	}

	/**
	 * A node whose offline alert fired and that is healthy again gets a resolved alert, so the
	 * notification centre and chat channels do not leave a critical "Node offline" standing. Rows
	 * older than a day (a recovery nobody was told about before this existed) are cleared quietly.
	 */
	async resolveRecoveredNodes(unhealthy: ReadonlySet<string>): Promise<void> {
		const now = this.ctx.now();
		const fired = this.ctx.sqlite
			.query<{ key: string; last_fired_at: number | null }, []>("SELECT key, last_fired_at FROM alert_state WHERE key LIKE 'node_offline:%'")
			.all();
		for (const row of fired) {
			const nodeId = row.key.slice('node_offline:'.length);
			if (unhealthy.has(nodeId)) continue;
			this.ctx.sqlite.run('DELETE FROM alert_state WHERE key = ?', [row.key]);
			const node = this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM nodes WHERE id = ?').get(nodeId);
			if (!node || !row.last_fired_at || now - row.last_fired_at > RECOVERY_NOTICE_WINDOW_MS) continue;
			await this.ctx.alerts.deliverSystem({
				key: row.key,
				title: 'Node back online',
				detail: `Node ${node.name} (${nodeId}) is healthy again.`,
				severity: 'info',
				status: 'resolved',
			});
		}
	}

	private async notify(alert: { key: string; title: string; detail: string; severity: 'info' | 'warning' | 'critical' }): Promise<void> {
		// A kind turned off in Alerts → System alerts sends nothing and starts no cooldown.
		if (!this.ctx.alerts.systemRoute(alert.key)) return;
		const last = this.ctx.sqlite
			.query<{ last_fired_at: number | null }, [string]>('SELECT last_fired_at FROM alert_state WHERE key = ?')
			.get(alert.key);
		const cooldown = this.ctx.policies.get().systemAlertRepeatMinutes * 60_000;
		if (last?.last_fired_at && this.ctx.now() - last.last_fired_at < cooldown) return;
		this.ctx.sqlite.run(
			'INSERT INTO alert_state (key, last_fired_at, last_value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET last_fired_at = excluded.last_fired_at, last_value = excluded.last_value',
			[alert.key, this.ctx.now(), alert.detail],
		);
		// Routed per kind and recorded in the Alerts history (docs/ALERTS.md).
		await this.ctx.alerts.deliverSystem(alert);
	}
}

function quotaValue(value: number, unit: string): string {
	if (unit === 'bytes') {
		if (value < 1024) return `${value} B`;
		if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
		if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
		return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	}
	if (unit === 'megabytes') return `${value} MB`;
	return String(value);
}

/** The useful part of a failed ACME order: lego's last `error="…"`, else the first line, capped. */
export function certificateIssueReason(error: string): string {
	const quoted = [...error.matchAll(/error="((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]!.replace(/\\"/g, '"'));
	const reason = (quoted.at(-1) ?? error.split('\n')[0] ?? error).trim();
	return reason.length > 300 ? `${reason.slice(0, 299)}…` : reason;
}

/**
 * The 5xx-after-promote rule: at least 20 requests since the promote, a 5xx ratio of 5% or more,
 * and at least double the ratio before (or 5xx where there were none). Returns the ratios on a hit.
 */
export function isPromoteSpike(
	before: { requests: number; status5xx: number },
	after: { requests: number; status5xx: number },
): { beforeRatio: number; afterRatio: number } | null {
	if (after.requests < SPIKE_MIN_REQUESTS) return null;
	const afterRatio = after.status5xx / after.requests;
	if (afterRatio < SPIKE_MIN_RATIO) return null;
	const beforeRatio = before.requests > 0 ? before.status5xx / before.requests : 0;
	if (beforeRatio > 0 && afterRatio < beforeRatio * SPIKE_FACTOR) return null;
	return { beforeRatio, afterRatio };
}
