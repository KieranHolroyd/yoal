import { building } from '$app/env';
import { deliverPush, type PushPayload } from '@yoal/core';
import type {
	ActivityStatus,
	ActivityStep,
	NoticeView,
	PlatformConfigStatus,
	SelfUpdateStatus
} from '@yoal/contracts';
import { core } from './core';
import { sqlite } from './db';
import { smtp } from './config';
import { platformMail } from './platform-mail';
import { pushStore, vapid } from './push';
import { sharedDomain, contentDomain } from './config';
import {
	availableUpdate,
	readUpdateLog,
	readUpdateStatus,
	selfUpdateAvailability,
	updatePending,
	updateRequestHooks,
	type UpdateStatusView
} from './self-update';
import { configRequestHooks, readConfigStatus, type ConfigStatusView } from './platform-config';

/**
 * The control plane's half of the notification centre (docs/NOTIFICATIONS.md §5):
 *
 * - push and email delivery for notifications (core only knows the people);
 * - notices only this host can see (shared-domain mode, the self-updater);
 * - mirrors of the two root helpers whose runs live in files, not tables: the self-updater and
 *   platform-config changes. Both restart the control plane mid-run, so the mirror is driven by a
 *   tick that re-reads the status file (and runs again on boot), keyed by a run id persisted in
 *   `settings` so the activity survives the restart.
 */

const RUN_KEY = 'inbox.self_update_run';
const ANNOUNCED_KEY = 'inbox.update_announced';

interface StoredRun {
	sourceId: string;
	requestedAt: number;
	actorId: string | null;
	target: string | null;
}

function readSetting<T>(key: string): T | null {
	try {
		const row = sqlite
			.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
			.get(key);
		return row ? (JSON.parse(row.value) as T) : null;
	} catch {
		return null;
	}
}

function writeSetting(key: string, value: unknown): void {
	try {
		sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[key, JSON.stringify(value), Date.now()]
		);
	} catch {
		// A read-only standby cannot write; the primary owns the mirror.
	}
}

// ── self-update ───────────────────────────────────────────────────────────────────────────────

const UPDATE_STEPS: Array<{ key: SelfUpdateStatus['phase']; label: string }> = [
	{ key: 'queued', label: 'Queued' },
	{ key: 'checking', label: 'Preflight' },
	{ key: 'building', label: 'Fetch' },
	{ key: 'canary', label: 'Test boot' },
	{ key: 'swapping', label: 'Switch over' },
	{ key: 'verifying', label: 'Verify' }
];

export function updateSteps(
	phase: SelfUpdateStatus['phase'],
	status: ActivityStatus
): ActivityStep[] {
	const at =
		phase === 'rolling-back'
			? UPDATE_STEPS.length - 1
			: phase === 'done'
				? UPDATE_STEPS.length
				: UPDATE_STEPS.findIndex((step) => step.key === phase);
	return UPDATE_STEPS.map((step, index) => ({
		key: step.key,
		label: step.label,
		state:
			status === 'succeeded' || index < at
				? 'done'
				: index === at
					? status === 'failed' || phase === 'rolling-back'
						? 'failed'
						: 'running'
					: status === 'failed' || status === 'cancelled'
						? 'skipped'
						: 'pending'
	}));
}

/** A dashboard rollback (D450) is one step: the updater's own swap back to the previous release. */
export function rollbackSteps(status: ActivityStatus): ActivityStep[] {
	return [
		{
			key: 'rolling-back',
			label: 'Roll back',
			state:
				status === 'succeeded'
					? 'done'
					: status === 'failed' || status === 'partial'
						? 'failed'
						: status === 'queued'
							? 'pending'
							: 'running'
		}
	];
}

/** The activity status for an updater status file. */
export function updateActivityStatus(
	status: UpdateStatusView | null,
	pending: boolean
): ActivityStatus {
	if (!status) return 'queued';
	if (status.running && status.stale) return 'failed';
	if (status.running) return status.phase === 'queued' ? 'queued' : 'running';
	if (pending) return 'queued';
	switch (status.outcome) {
		case 'updated':
		case 'up-to-date':
			return 'succeeded';
		case 'skipped':
			return 'cancelled';
		case 'rolled-back':
			// A requested rollback (D450) that landed is a success; an update that fell back is not.
			return status.kind === 'rollback' ? 'succeeded' : 'partial';
		default:
			return 'failed';
	}
}

function updateTitle(run: StoredRun, status: UpdateStatusView | null): string {
	const to = status?.toVersion ?? run.target;
	if (status?.kind === 'rollback') return to ? `Roll Yoal back to v${to}` : 'Roll Yoal back';
	return to ? `Update Yoal to v${to}` : 'Update Yoal';
}

const START_TIMEOUT_MS = 2 * 60_000;
const NEVER_STARTED =
	'The updater never started. Check `systemctl status yoal-update-self.path` and `journalctl -u yoal-update-self`.';

/** Re-read the updater's files and move the mirrored activity along. */
export function syncSelfUpdate(): void {
	if (selfUpdateAvailability() === 'unmanaged') return;
	const status = readUpdateStatus();
	const pending = updatePending();
	let run = readSetting<StoredRun>(RUN_KEY);
	// A run started outside the dashboard (the CLI, an automatic update) gets its own activity.
	if (status?.running && (!run || Date.parse(status.startedAt) > run.requestedAt + 5 * 60_000)) {
		run = {
			sourceId: `run-${Date.parse(status.startedAt)}`,
			requestedAt: Date.parse(status.startedAt),
			actorId: null,
			target: status.toVersion
		};
		writeSetting(RUN_KEY, run);
	}
	if (!run) return;
	const existing = core.inbox.activities.stateOf('self-update', run.sourceId);
	if (existing?.finished) return;
	// The status file still describes the previous run until the updater picks the request up.
	const ours = status && Date.parse(status.updatedAt) >= run.requestedAt - 1000;
	// Nothing has reported on the request for two minutes: the path unit is missing or broken.
	const neverStarted = !ours && Date.now() - run.requestedAt > START_TIMEOUT_MS;
	const activityStatus = ours
		? updateActivityStatus(status, pending)
		: neverStarted
			? 'failed'
			: 'queued';
	const before = existing?.status ?? null;
	core.inbox.activities.track({
		source: 'self-update',
		sourceId: run.sourceId,
		kind: 'self-update',
		title: updateTitle(run, ours ? status : null),
		orgId: null,
		visibility: 'platform',
		status: activityStatus,
		message: ours
			? status!.message
			: neverStarted
				? NEVER_STARTED
				: 'Waiting for systemd to start the updater…',
		steps:
			ours && status!.kind === 'rollback'
				? rollbackSteps(activityStatus)
				: updateSteps(ours ? status!.phase : 'queued', activityStatus),
		subject: { kind: 'platform', id: 'control-plane', label: 'Control plane' },
		actor: run.actorId
			? { type: 'user', id: run.actorId }
			: { type: 'system', id: null, name: 'Updater' },
		href: '/settings/updates',
		hasLog: true,
		error: neverStarted
			? NEVER_STARTED
			: activityStatus === 'failed' || activityStatus === 'partial'
				? (status?.message ?? null)
				: null
	});
	const after = core.inbox.activities.stateOf('self-update', run.sourceId);
	if (after?.finished && before !== after.status) {
		const version = (ours ? status?.toVersion : null) ?? run.target;
		const to = version ? `v${version}` : 'the new version';
		core.inbox.notifications.publish({
			topic: 'update.finished',
			severity:
				after.status === 'succeeded'
					? 'success'
					: after.status === 'partial'
						? 'warning'
						: 'critical',
			title:
				after.status === 'succeeded'
					? status?.outcome === 'up-to-date'
						? 'Yoal was already up to date'
						: `Yoal updated to ${to}`
					: after.status === 'partial'
						? `The update to ${to} was rolled back`
						: `The update to ${to} failed`,
			body: neverStarted ? NEVER_STARTED : ours ? status!.message : null,
			audience: { type: 'platform', capability: 'platform:updates' },
			href: '/settings/updates',
			activityId: after.id,
			groupKey: `update.finished:${run.sourceId}`,
			actorUserId: run.actorId
		});
		core.inbox.notices.changed();
	}
}

function updateLogLines(): string[] {
	return readUpdateLog().lines.map(
		(line) => `${line.at.slice(11, 19)} ${line.level === 'output' ? '  ' : ''}${line.text}`
	);
}

// ── platform config ───────────────────────────────────────────────────────────────────────────

const CONFIG_STEPS: Array<{ key: PlatformConfigStatus['phase']; label: string }> = [
	{ key: 'queued', label: 'Queued' },
	{ key: 'applying', label: 'Apply' },
	{ key: 'installing', label: 'Install' },
	{ key: 'restarting', label: 'Restart' }
];

function configActivityStatus(status: ConfigStatusView): ActivityStatus {
	if (status.running && status.stale) return 'failed';
	if (status.running) return status.phase === 'queued' ? 'queued' : 'running';
	switch (status.outcome) {
		case 'applied':
		case 'unchanged':
			return 'succeeded';
		case 'reverted':
			return 'partial';
		default:
			return 'failed';
	}
}

function configTitle(action: string, section?: string | null): string {
	if (action === 'configure' && section) return `Apply ${section.replace(/-/g, ' ')} settings`;
	if (action === 'backups') return 'Change control-plane backups';
	if (action === 'restore-drill') return 'Run a restore drill';
	return 'Apply platform settings';
}

export function syncPlatformConfig(): void {
	const status = readConfigStatus();
	if (!status?.requestId) return;
	const existing = core.inbox.activities.stateOf('platform-config', status.requestId);
	if (existing?.finished) return;
	const activityStatus = configActivityStatus(status);
	const at =
		status.phase === 'done'
			? CONFIG_STEPS.length
			: CONFIG_STEPS.findIndex((step) => step.key === status.phase);
	core.inbox.activities.track({
		source: 'platform-config',
		sourceId: status.requestId,
		kind: `platform-config.${status.action}`,
		title: configTitle(status.action, status.section),
		orgId: null,
		visibility: 'platform',
		status: activityStatus,
		message: status.message,
		steps: CONFIG_STEPS.map((step, index) => ({
			key: step.key,
			label: step.label,
			state:
				activityStatus === 'succeeded' || index < at
					? 'done'
					: index === at
						? activityStatus === 'failed'
							? 'failed'
							: 'running'
						: 'pending'
		})),
		subject: {
			kind: 'platform',
			id: status.section ?? status.action,
			label: status.section ?? status.action
		},
		href: status.section ? `/settings/${status.section}` : '/settings',
		error: activityStatus === 'failed' || activityStatus === 'partial' ? status.message : null
	});
}

// ── notices this host owns ────────────────────────────────────────────────────────────────────

function registerHostNotices(): void {
	core.inbox.notices.register('shared-domain', (): NoticeView | null =>
		sharedDomain
			? {
					id: 'shared-domain',
					severity: 'warning',
					title: 'Shared-domain mode',
					body: `Deployed sites are served from ${contentDomain}, the same domain as this dashboard. Move content to a separate domain before using this with untrusted sites (D19).`,
					href: '/settings/domains',
					actionLabel: 'Open domains',
					presentation: 'inbox',
					hideOn: [],
					// D19: the warning is persistent.
					dismissible: false,
					version: contentDomain
				}
			: null
	);
	core.inbox.notices.register('update-available', async (principal): Promise<NoticeView | null> => {
		if (!core.ctx.platformIam.can(principal, 'platform:updates')) return null;
		const update = await availableUpdate().catch(() => null);
		if (!update) return null;
		return {
			id: 'update-available',
			severity: 'info',
			title: `Yoal ${update.latest} is available`,
			body: `You are running ${update.current}. Updates are test-booted against a copy of your data first and roll back on their own if anything fails.`,
			href: '/settings/updates',
			actionLabel: 'Review and install',
			presentation: 'inbox',
			hideOn: ['/settings/updates'],
			dismissible: true,
			version: update.latest
		};
	});
	core.inbox.notices.register('update-approval', (principal): NoticeView | null => {
		if (!core.ctx.platformIam.can(principal, 'platform:updates')) return null;
		const status = readUpdateStatus();
		const approval = status && !status.running ? status.approval : undefined;
		if (!approval) return null;
		return {
			id: 'update-approval',
			severity: 'warning',
			title: `v${approval.version} needs your approval`,
			body: 'It changes or removes existing data in the control database, so the updater stopped before installing it. Review the SQL and approve it in Platform → Updates.',
			href: '/settings/updates',
			actionLabel: 'Review migrations',
			presentation: 'inbox',
			hideOn: ['/settings/updates'],
			dismissible: false,
			version: approval.version
		};
	});
}

/** Tell platform admins once about each newer release (the notice stays until it is installed). */
async function announceUpdate(): Promise<void> {
	const update = await availableUpdate().catch(() => null);
	if (!update) return;
	const announced = readSetting<string>(ANNOUNCED_KEY);
	if (announced === update.latest) return;
	writeSetting(ANNOUNCED_KEY, update.latest);
	core.inbox.notifications.publish({
		topic: 'update.available',
		severity: 'info',
		title: `Yoal ${update.latest} is available`,
		body: `You are running ${update.current}.`,
		audience: { type: 'platform', capability: 'platform:updates' },
		href: '/settings/updates',
		actions: [{ label: 'Review and install', href: '/settings/updates', primary: true }],
		groupKey: 'update.available'
	});
}

/** Which outside channels can reach people on this install (the preferences page greys out the rest). */
export function deliveryChannels(): { push: boolean; email: boolean } {
	return { push: Boolean(vapid), email: Boolean(smtp) || platformMailRouteReady() };
}

function platformMailRouteReady(): boolean {
	try {
		return Boolean(core.email.platformMailRoute());
	} catch {
		return false;
	}
}

// ── delivery ──────────────────────────────────────────────────────────────────────────────────

function wireDelivery(): void {
	core.inbox.notifications.setDelivery({
		push: vapid
			? async (userIds, payload) => {
					const wanted = new Set(userIds);
					const targets = pushStore.all().filter((device) => wanted.has(device.userId));
					if (targets.length === 0) return;
					const body: PushPayload = {
						title: payload.title,
						body: payload.body,
						tag: payload.tag,
						url: payload.url,
						severity: payload.severity === 'success' ? 'info' : payload.severity,
						timestamp: Date.now()
					};
					await deliverPush(pushStore, targets, body, vapid!);
				}
			: undefined,
		email: async (to, message) => {
			await Promise.allSettled(
				to.map((address) =>
					platformMail.send({ to: address, subject: message.subject, text: message.text })
				)
			);
		}
	});
}

// ── start ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Wire the centre into this process. `mayAct` gates the writers (the mirrors and announcements)
 * the same way every other background loop is gated, so a standby only serves reads.
 */
export function initInbox(mayAct: () => boolean): void {
	if (building) return;
	const global = globalThis as typeof globalThis & { __yoalInbox?: boolean };
	if (global.__yoalInbox) return;
	global.__yoalInbox = true;
	wireDelivery();
	registerHostNotices();
	core.inbox.activities.registerSource('self-update', {
		log: () => updateLogLines(),
		refresh: () => syncSelfUpdate()
	});
	core.inbox.activities.registerSource('platform-config', { refresh: () => syncPlatformConfig() });
	let mirrorTimer: ReturnType<typeof setTimeout> | null = null;
	const scheduleMirror = (delayMs: number) => {
		if (mirrorTimer) clearTimeout(mirrorTimer);
		mirrorTimer = setTimeout(runMirror, delayMs);
		mirrorTimer.unref?.();
	};
	const runMirror = () => {
		mirrorTimer = null;
		tick();
		// Poll every 2 s only while an update or platform-config run is in flight; otherwise back off
		// to 30 s so idle nodes do not read and parse status files synchronously every 2 s (H5).
		const busy =
			updatePending() ||
			Boolean(readUpdateStatus()?.running) ||
			Boolean(readConfigStatus()?.running);
		scheduleMirror(busy ? 2_000 : 30_000);
	};

	updateRequestHooks.push((principal, target) => {
		const run: StoredRun = {
			sourceId: `req-${Date.now()}`,
			requestedAt: Date.now(),
			actorId: principal.userId,
			target
		};
		writeSetting(RUN_KEY, run);
		syncSelfUpdate();
		scheduleMirror(2_000);
	});
	configRequestHooks.push((principal, id, action, section) => {
		core.inbox.activities.track({
			source: 'platform-config',
			sourceId: id,
			kind: `platform-config.${action}`,
			title: configTitle(action, section),
			orgId: null,
			visibility: 'platform',
			status: 'queued',
			message: 'Waiting for the root helper…',
			steps: CONFIG_STEPS.map((step, index) => ({
				key: step.key,
				label: step.label,
				state: index === 0 ? 'running' : 'pending'
			})),
			subject: { kind: 'platform', id: section ?? action, label: section ?? action },
			actor: { type: 'user', id: principal.userId },
			href: section ? `/settings/${section}` : '/settings'
		});
		scheduleMirror(2_000);
	});

	const tick = () => {
		if (!mayAct()) return;
		try {
			syncSelfUpdate();
			syncPlatformConfig();
		} catch (error) {
			console.error('[inbox] host mirror failed:', (error as Error).message);
		}
	};
	scheduleMirror(1_000);
	setInterval(() => {
		if (mayAct()) void announceUpdate().catch(() => undefined);
	}, 15 * 60_000).unref?.();
	setTimeout(() => {
		if (mayAct()) void announceUpdate().catch(() => undefined);
	}, 30_000).unref?.();
}
