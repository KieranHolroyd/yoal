import { randomUUID } from 'node:crypto';
import { s3StoreConfigured } from './s3-store.js';
import {
	LITESTREAM_NOT_LISTED,
	litestreamLineage,
	parseLitestreamUnit,
	replicationFrom03,
	replicationFrom05,
	type LitestreamCommand,
	type Replication
} from './litestream-health.js';
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { platformDbPath } from '@yoal/db';
import {
	PLATFORM_CONFIG_DEFAULTS,
	PLATFORM_CONFIG_SECRET_KEYS,
	PLATFORM_CONFIG_SECTIONS,
	PLATFORM_CONFIG_STALE_MS,
	SELF_UPDATE_DEFAULTS,
	parsePlatformConfigRequest,
	type PlatformConfigRequest,
	type PlatformConfigSection,
	type PlatformConfigStatus,
	type Principal,
	type RestoreDrillStatus
} from '@yoal/contracts';
import type { DomainSettings, PlatformObjectStoreKind } from '@yoal/contracts';
import {
	EmailNotifier,
	R2ObjectStore,
	SmsNotifier,
	SmtpEmailTransport,
	TwilioSmsTransport,
	chatNotifier,
	webhookNotifierFor,
	type ChatChannel,
	type TwilioOptions
} from '@yoal/core';
import { localRestartPending, localSettingsEnabled, saveLocalSettings } from './local-settings';
import { canManagePlatform } from './self-update';

/**
 * Dashboard side of platform settings (docs/OPS.md §4.3). This process is unprivileged and cannot
 * write `/etc/yoal/yoal.env`; it validates, then drops a request for the root helper
 * (`yoal-platform-config`), which validates again, applies it and restarts the control plane.
 * Settings are read back from this process's own environment, which is the env file as of the
 * last (re)start.
 */

/**
 * Email, R2/backups and alert settings (and the database download) are for the owner only: a
 * platform admin (DESIGN §6.2, admin-plugin role) who is also the owner of the org they are signed
 * in to, in an interactive dashboard session. Org admins, API keys and MCP tokens never qualify.
 * On a single-user install that is the bootstrap user.
 */
export function canConfigurePlatform(principal: Principal | undefined): boolean {
	return canManagePlatform(principal) && principal?.permissions.has('iam:manage-owners') === true;
}

export const OWNER_ONLY_MESSAGE = 'Only the owner can change email, backup and alert settings.';

const env = process.env;
const paths = {
	requestFile: env.YOAL_CONFIG_REQUEST_FILE ?? PLATFORM_CONFIG_DEFAULTS.requestFile,
	statusFile: env.YOAL_CONFIG_STATUS_FILE ?? PLATFORM_CONFIG_DEFAULTS.statusFile,
	pathUnit: env.YOAL_CONFIG_PATH_UNIT ?? PLATFORM_CONFIG_DEFAULTS.pathUnit,
	releaseMeta: env.YOAL_RELEASE_META ?? SELF_UPDATE_DEFAULTS.releaseMeta,
	drillStatus: join(env.YOAL_RESTORE_DRILL_DIR ?? '/var/lib/yoal/drill', 'status.json'),
	litestreamBin: PLATFORM_CONFIG_DEFAULTS.litestreamBin,
	litestreamConfig: PLATFORM_CONFIG_DEFAULTS.litestreamConfig,
	litestreamUnit: env.YOAL_LITESTREAM_UNIT_FILE ?? '/etc/systemd/system/yoal-litestream.service',
	backupsDir: join(dirname(env.YOAL_DATA_DIR ?? '/var/lib/yoal/data'), 'backups'),
	dbPath: platformDbPath(env.YOAL_DATA_DIR ?? '.data')
};

/**
 * - `local`: a dev server (`vite dev`); settings are saved to `.data/platform-settings.json` and
 *   apply after a restart (lib/server/local-settings.ts)
 * - `unmanaged`: a production build that is not an installed release; settings come from its env
 * - `not-enabled`: installed, but the root helper's units are missing
 * - `ready`: the dashboard can change settings
 */
export type ConfigAvailability = 'local' | 'unmanaged' | 'not-enabled' | 'ready';

export function configAvailability(): ConfigAvailability {
	if (!existsSync(paths.releaseMeta)) return localSettingsEnabled ? 'local' : 'unmanaged';
	if (!existsSync(paths.pathUnit)) return 'not-enabled';
	return 'ready';
}

export type ConfigStatusView = PlatformConfigStatus & { stale: boolean };

export function readConfigStatus(): ConfigStatusView | null {
	try {
		const status = JSON.parse(readFileSync(paths.statusFile, 'utf8')) as PlatformConfigStatus;
		if (typeof status?.running !== 'boolean' || typeof status.updatedAt !== 'string') return null;
		const age = Date.now() - Date.parse(status.updatedAt);
		return { ...status, stale: status.running && !(age < PLATFORM_CONFIG_STALE_MS) };
	} catch {
		return null;
	}
}

/** Dev server: validate like the helper would, then save to the local settings file. Returns changed keys. */
export function saveConfigLocally(principal: Principal, body: RequestBody): string[] {
	const parsed = parsePlatformConfigRequest({
		id: `local_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
		requestedAt: new Date().toISOString(),
		by: principal.userId,
		...body
	});
	if (!parsed.ok) throw new Error(parsed.error);
	if (parsed.request.action !== 'configure')
		throw new Error('Litestream backups and restore drills only run on an installed server.');
	return saveLocalSettings(parsed.request);
}

export { localRestartPending };

export function configPending(): boolean {
	return existsSync(paths.requestFile);
}

export function configInFlight(status = readConfigStatus()): boolean {
	return configPending() || Boolean(status?.running && !status.stale);
}

type RequestBody =
	| {
			action: 'configure';
			section: PlatformConfigSection;
			set: Record<string, string>;
			unset: string[];
	  }
	| { action: 'backups'; enabled: boolean }
	| { action: 'restore-drill' }
	| { action: 'push-keys' }
	| { action: 'telemetry'; enabled: boolean; purgeData: boolean }
	| { action: 'telemetry-memory'; memoryMb: number | null }
	| { action: 'telemetry-restart' }
	| ({ action: 'domains'; cloudflareToken?: string } & DomainSettings)
	| {
			action: 'object-store';
			kind: PlatformObjectStoreKind;
			set: Record<string, string>;
			gcsCredentials?: string;
			copy: boolean;
	}
	| { action: 'sync'; set: Record<string, string>; unset: string[]; gcsCredentials?: string; digest: string };

/** Where a standby remembers the last primary record it tried to apply (survives its restart). */
const syncAttemptFile = join(env.YOAL_DATA_DIR ?? '.data', 'platform-env-sync.json');

/**
* A standby's settings differ from the primary's record (core platform-env-sync): queue a `sync`
* for this host's root helper. A record already tried is not tried again — if it was reverted, the
* next record (a later change on the primary) is — so a setting this host cannot start with never
* turns into a restart loop. The readiness check reports the mismatch meanwhile.
*/
export function applyPlatformEnvSync(change: {
	set: Record<string, string>;
	unset: string[];
	gcsCredentials: string | null;
	digest: string;
}): void {
	if (configAvailability() !== 'ready' || configInFlight()) return;
	try {
		const last = JSON.parse(readFileSync(syncAttemptFile, 'utf8')) as { digest?: string };
		if (last.digest === change.digest) return;
	} catch {
		// never tried
	}
	try {
		const id = `cfg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
		const parsed = parsePlatformConfigRequest({
			id,
			requestedAt: new Date().toISOString(),
			by: 'system',
			action: 'sync',
			set: change.set,
			unset: change.unset,
			digest: change.digest,
			...(change.gcsCredentials ? { gcsCredentials: change.gcsCredentials } : {})
		});
		if (!parsed.ok) throw new Error(parsed.error);
		writeRequest(parsed.request);
		// Recorded only once queued: a failed parse or enqueue must be retried on the next tick.
		writeFileSync(syncAttemptFile, `${JSON.stringify({ digest: change.digest, at: new Date().toISOString() })}\n`, { mode: 0o600 });
		console.info(`[ha] queued the primary's settings for this host (${Object.keys(change.set).length + change.unset.length} key(s))`);
	} catch (error) {
		console.error('[ha] could not queue the primary\'s settings:', error instanceof Error ? error.message : error);
	}
}

/**
 * H40 (D303): this read-only standby won the control lease. Queue `control-promote` for this host's
 * root helper, which stops the follower, sets YOAL_CONTROL_ROLE=primary and restarts this unit.
 * The helper runs in its own oneshot unit, so this returns as soon as the request is written.
 * Returns false when it could not be queued (core asks again on the next lease tick).
 */
export function requestControlPromote(input: { nodeId: string; epoch: number }): boolean {
	if (configAvailability() !== 'ready') {
		console.error('[ha] cannot ask the root helper to promote this control plane: yoal-platform-config is not installed');
		return false;
	}
	const parsed = parsePlatformConfigRequest({
		id: `cfg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
		requestedAt: new Date().toISOString(),
		by: 'system',
		action: 'control-promote',
		nodeId: input.nodeId,
		epoch: input.epoch
	});
	if (!parsed.ok) {
		console.error(`[ha] invalid promotion request: ${parsed.error}`);
		return false;
	}
	// A pending settings request is replaced: the promotion restart takes precedence, and a
	// standby's sync is re-derived from the record once it serves.
	writeRequest(parsed.request);
	return true;
}

/** Validate (same rules as the helper) and queue a request. Returns its id. Throws on bad input. */
/**
 * Called after every platform-config request is written (the notification centre mirrors it as an
 * activity, docs/NOTIFICATIONS.md §5.3). Hooks, not an import, because `core` imports this module.
 */
export const configRequestHooks: Array<(principal: Principal, id: string, action: string, section: string | null) => void> = [];

export function submitConfigRequest(principal: Principal, body: RequestBody): string {
	const id = `cfg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
	const parsed = parsePlatformConfigRequest({
		id,
		requestedAt: new Date().toISOString(),
		by: principal.userId,
		...body
	});
	if (!parsed.ok) throw new Error(parsed.error);
	writeRequest(parsed.request);
	const section = (parsed.request as { section?: string }).section ?? null;
	for (const hook of configRequestHooks) {
		try {
			hook(principal, id, parsed.request.action, section);
		} catch (error) {
			console.error('[platform-config] request hook failed:', (error as Error).message);
		}
	}
	return id;
}

function writeRequest(request: PlatformConfigRequest): void {
	mkdirSync(dirname(paths.requestFile), { recursive: true });
	const tmp = `${paths.requestFile}.${process.pid}.tmp`;
	// May contain credentials: owner-only. Root reads it, then deletes it.
	writeFileSync(tmp, `${JSON.stringify(request)}\n`, { mode: 0o600 });
	renameSync(tmp, paths.requestFile);
}

// -------------------------------------------------------------- current values

export interface SectionView {
	/** Non-secret values as currently running. */
	values: Record<string, string>;
	/** Secret keys that have a value (the value itself is never sent to the browser). */
	secretsSet: string[];
	configured: boolean;
}

export function currentSection(section: PlatformConfigSection): SectionView {
	const values: Record<string, string> = {};
	const secretsSet: string[] = [];
	for (const key of PLATFORM_CONFIG_SECTIONS[section]) {
		const value = env[key];
		if (!value) continue;
		if (PLATFORM_CONFIG_SECRET_KEYS.has(key)) secretsSet.push(key);
		else values[key] = value;
	}
	const configured =
		section === 'backups'
			? s3StoreConfigured(env)
			: section === 'email'
				? Boolean(env.YOAL_SMTP_HOST)
				: section === 'sms'
					? Boolean(
							env.YOAL_TWILIO_ACCOUNT_SID && env.YOAL_TWILIO_AUTH_TOKEN && env.YOAL_TWILIO_FROM
						)
					: section === 'system'
						? true
						: section === 'assistant'
						? Boolean(
								env.YOAL_ASSISTANT_BASE_URL &&
								env.YOAL_ASSISTANT_MODEL &&
								env.YOAL_ASSISTANT_DISABLED !== '1'
							)
						: Boolean(
								env.YOAL_ALERT_WEBHOOK ||
									env.YOAL_ALERT_EMAIL ||
									env.YOAL_ALERT_SMS ||
									env.YOAL_ALERT_DISCORD_WEBHOOK ||
									env.YOAL_ALERT_SLACK_WEBHOOK ||
									(env.YOAL_ALERT_TELEGRAM_BOT_TOKEN && env.YOAL_ALERT_TELEGRAM_CHAT_ID) ||
									env.YOAL_ALERT_NTFY_URL
							);
	return { values, secretsSet, configured };
}

/** Artifacts live in R2 too, so its credentials cannot be removed (and a new bucket hides old releases). */
export const artifactsInR2 = (env.YOAL_OBJECT_STORE ?? 'local') === 'r2';

// ---------------------------------------------------------------- host health

export interface UnitState {
	active: string;
	enabled: string;
	/** Timers only: next scheduled run. */
	next: string | null;
	/** Timers only: last run. */
	last: string | null;
}

async function exec(
	cmd: string[],
	timeoutMs: number
): Promise<{ code: number; stdout: string } | null> {
	try {
		const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore', env: process.env });
		const timer = setTimeout(() => proc.kill(), timeoutMs);
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		clearTimeout(timer);
		return { code, stdout };
	} catch {
		return null;
	}
}

function usecToIso(value: string | undefined): string | null {
	if (!value || value === 'n/a' || value === '0') return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** `systemctl show` works unprivileged over the system bus; null when it is unavailable. */
async function unitStates(units: string[]): Promise<Record<string, UnitState> | null> {
	const result = await exec(
		[
			'systemctl',
			'show',
			'--timestamp=utc',
			'-p',
			'Id,ActiveState,UnitFileState,NextElapseUSecRealtime,LastTriggerUSec',
			...units
		],
		3_000
	);
	if (!result || result.code !== 0) return null;
	const states: Record<string, UnitState> = {};
	for (const block of result.stdout.trim().split(/\n\s*\n/)) {
		const fields = new Map(
			block
				.split('\n')
				.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
		);
		const id = fields.get('Id');
		if (!id) continue;
		states[id] = {
			active: fields.get('ActiveState') || 'unknown',
			enabled: fields.get('UnitFileState') || 'unknown',
			next: usecToIso(fields.get('NextElapseUSecRealtime')),
			last: usecToIso(fields.get('LastTriggerUSec'))
		};
	}
	return states;
}

export type { Replication } from './litestream-health.js';

let replicationCache: { at: number; value: Replication } | null = null;
let replicationRun: Promise<Replication | null> | null = null;

/**
 * The backup units' `systemctl show`, shared by callers that poll (the settings pages re-run their
 * loads every few seconds) for this long. Callers that pass `force` always spawn.
 */
const UNIT_REUSE_MS = 5_000;
let unitCache: { at: number; key: string; states: Promise<Record<string, UnitState> | null> } | null = null;

async function cachedUnitStates(units: string[], force: boolean): Promise<Record<string, UnitState> | null> {
	const key = units.join(' ');
	if (!force && unitCache && unitCache.key === key && Date.now() - unitCache.at < UNIT_REUSE_MS) return unitCache.states;
	const states = unitStates(units);
	unitCache = { at: Date.now(), key, states };
	return states;
}

/** The next status read asks R2 again instead of using the cached answer. */
export function clearBackupHealthCache(): void {
	replicationCache = null;
	unitCache = null;
}

/**
 * The Litestream that replicates the platform database: the installed unit's `ExecStart`
 * (`restore.sh` and the drill read it the same way). `YOAL_LITESTREAM_CONFIG` overrides the config;
 * without a readable unit, the 0.3 defaults.
 */
function litestreamCommand(): LitestreamCommand {
	let unit: { bin: string; config: string } | null = null;
	try {
		unit = parseLitestreamUnit(readFileSync(paths.litestreamUnit, 'utf8'));
	} catch {
		unit = null;
	}
	const bin = unit?.bin ?? paths.litestreamBin;
	const config = env.YOAL_LITESTREAM_CONFIG ?? unit?.config ?? paths.litestreamConfig;
	return { bin, config, lineage: litestreamLineage(bin, config) };
}

/**
 * What R2 actually holds, from the live lineage's Litestream. This is the real signal: a running
 * process with no recent objects is a silent failure (OPS §7.1).
 *
 * Answers come from a cache: within a minute it is returned as is; after that it is still returned
 * at once while one check refreshes it in the background, so a page never waits on R2 except for
 * the very first read or an explicit refresh (`force`). Concurrent callers share one check.
 */
async function replication({ force = false } = {}): Promise<Replication | null> {
	const command = litestreamCommand();
	if (!existsSync(command.bin) || !existsSync(command.config)) return null;
	if (!force && replicationCache) {
		if (Date.now() - replicationCache.at >= 60_000) void refreshReplication(command);
		return replicationCache.value;
	}
	return refreshReplication(command);
}

function refreshReplication(command: LitestreamCommand): Promise<Replication | null> {
	replicationRun ??= checkReplication(command)
		.then((value) => {
			replicationCache = { at: Date.now(), value };
			return value;
		})
		.catch(() => replicationCache?.value ?? null)
		.finally(() => {
			replicationRun = null;
		});
	return replicationRun;
}

async function checkReplication(command: LitestreamCommand): Promise<Replication> {
	const base = [command.bin];
	if (command.lineage === '0.5') {
		const ltx = (level: string) =>
			exec([...base, 'ltx', '-json', '-level', level, '-config', command.config, paths.dbPath], 15_000);
		const [recent, status] = await Promise.all([
			ltx('0'),
			exec([...base, 'status', '-json', '-config', command.config, paths.dbPath], 5_000)
		]);
		if (!recent) return { ok: false, latestAt: null, lagSeconds: null, generations: 0, error: 'Litestream could not be run.' };
		// Level 0 holds the newest uploads; after compaction it can be empty, and the daily snapshot
		// (level 9) is the next small listing. Level 1 holds thousands of files.
		let listing = recent.code === 0 ? recent.stdout : null;
		if (listing !== null && /^\s*(\[\s*\]|null)?\s*$/.test(listing)) {
			const snapshots = await ltx('9');
			listing = snapshots && snapshots.code === 0 ? snapshots.stdout : null;
		}
		return replicationFrom05({
			ltx: listing,
			status: status && status.code === 0 ? status.stdout : null,
			databasePath: paths.dbPath,
			now: Date.now()
		});
	}
	const result = await exec([...base, 'generations', '-config', command.config, paths.dbPath], 15_000);
	if (!result || result.code !== 0)
		return {
			ok: false,
			latestAt: null,
			lagSeconds: null,
			generations: 0,
			error: result ? LITESTREAM_NOT_LISTED : 'Litestream could not be run.'
		};
	return replicationFrom03(result.stdout, Date.now());
}

export function readDrillStatus(): RestoreDrillStatus | null {
	try {
		const status = JSON.parse(readFileSync(paths.drillStatus, 'utf8')) as RestoreDrillStatus;
		return typeof status?.ok === 'boolean' && typeof status.at === 'string' ? status : null;
	} catch {
		return null;
	}
}

export interface LocalSnapshot {
	name: string;
	kind: 'pre-upgrade' | 'pre-update' | 'pre-restore' | 'pre-install' | 'other';
	bytes: number;
	createdAt: string;
}

/** Snapshots the installer, updater and restore keep under /var/lib/yoal/backups. */
export function localSnapshots(): LocalSnapshot[] {
	try {
		return readdirSync(paths.backupsDir)
			.filter((name) => name.endsWith('.db') && !name.startsWith('download-'))
			.map((name): LocalSnapshot => {
				const info = statSync(join(paths.backupsDir, name));
				const kind = (['pre-upgrade', 'pre-update', 'pre-restore', 'pre-install'] as const).find(
					(prefix) => name.startsWith(prefix)
				);
				return {
					name,
					kind: kind ?? 'other',
					bytes: info.size,
					createdAt: info.mtime.toISOString()
				};
			})
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.slice(0, 20);
	} catch {
		return [];
	}
}

export interface BackupHealth {
	litestreamInstalled: boolean;
	litestream: UnitState | null;
	drillTimer: UnitState | null;
	drillRunning: boolean;
	replication: Replication | null;
	drill: RestoreDrillStatus | null;
	/** True when Litestream is enabled (whether or not it is healthy). */
	enabled: boolean;
}

export async function backupHealth({ force = false } = {}): Promise<BackupHealth> {
	const states = await cachedUnitStates(
		['yoal-litestream.service', 'yoal-restore-drill.timer', 'yoal-restore-drill.service'],
		force
	);
	const litestream = states?.['yoal-litestream.service'] ?? null;
	const enabled = litestream ? litestream.enabled === 'enabled' : false;
	return {
		litestreamInstalled: existsSync(paths.litestreamBin),
		litestream,
		drillTimer: states?.['yoal-restore-drill.timer'] ?? null,
		drillRunning: ['active', 'activating'].includes(
			states?.['yoal-restore-drill.service']?.active ?? ''
		),
		replication: enabled ? await replication({ force }) : null,
		drill: readDrillStatus(),
		enabled
	};
}

// ---------------------------------------------------------- database download

/** A consistent copy of the live database (`VACUUM INTO`), for an offline backup. */
export function snapshotForDownload(sqlite: {
	run(sql: string, params?: unknown[]): unknown;
}): string {
	mkdirSync(paths.backupsDir, { recursive: true });
	// Leftovers from earlier downloads (the response stream may have been abandoned).
	for (const name of readdirSync(paths.backupsDir))
		if (name.startsWith('download-')) rmSync(join(paths.backupsDir, name), { force: true });
	const path = join(paths.backupsDir, `download-${Date.now()}.db`);
	sqlite.run('VACUUM INTO ?', [path]);
	return path;
}

// ---------------------------------------------------------------------- tests

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Write, read back and delete a small object with the given credentials. */
export async function testR2(options: {
	accountId: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	endpoint?: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
	const store = new R2ObjectStore(options);
	const key = `yoal/healthcheck/${randomUUID()}.txt`;
	const body = new TextEncoder().encode(`yoal connection test ${new Date().toISOString()}\n`);
	try {
		await withTimeout(store.put(key, body, 'text/plain'), 10_000);
		const read = await withTimeout(store.get(key), 10_000);
		if (read.byteLength !== body.byteLength) throw new Error('read back a different object');
		await withTimeout(store.delete(key), 10_000);
		return { ok: true };
	} catch (error) {
		const message = errorMessage(error);
		const hint = / 403/.test(message)
			? 'Access denied: the token needs Object Read & Write on this bucket.'
			: / 404/.test(message) || /NoSuchBucket/.test(message)
				? 'The bucket does not exist in this account.'
				: / 401/.test(message) || /InvalidAccessKeyId|SignatureDoesNotMatch/.test(message)
					? 'The access key or secret is wrong.'
					: /S3 (PUT|GET|DELETE) .* failed: \d{3}/.test(message)
						? message.replace(/<[^>]+>/g, ' ').slice(0, 200)
						: `Could not reach ${options.endpoint ?? `${options.accountId}.r2.cloudflarestorage.com`} (${message.slice(0, 120)}). Check the account ID or endpoint.`;
		return { ok: false, error: hint };
	}
}

export async function testSmtp(
	options: {
		host: string;
		port: number;
		user: string;
		password: string;
		from: string;
		secure: boolean;
	},
	to: string
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const transport = new SmtpEmailTransport(options);
		await withTimeout(
			new EmailNotifier(transport, to).notify({
				title: 'Test email',
				detail:
					'Yoal can send email with these settings. Sign-in links, invitations and alerts will use them.',
				severity: 'info'
			}),
			20_000
		);
		return { ok: true };
	} catch (error) {
		return { ok: false, error: errorMessage(error).slice(0, 300) };
	}
}

export async function testWebhook(
	url: string,
	secret?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		await withTimeout(
			webhookNotifierFor(url, { secret }).notify({
				key: 'test',
				title: 'Test alert',
				detail: 'This is a test alert from Yoal. Real alerts look like this.',
				severity: 'info',
				status: 'firing',
				...(env.YOAL_PLATFORM_ORIGIN
					? { url: `${env.YOAL_PLATFORM_ORIGIN.replace(/\/$/, '')}/alerts` }
					: {}),
				labels: {}
			}),
			10_000
		);
		return { ok: true };
	} catch (error) {
		return { ok: false, error: errorMessage(error).slice(0, 300) };
	}
}

/**
 * Send one test alert through a chat channel built from env-shaped `values` (the new settings,
 * with blank secrets already filled from the running ones).
 */
export async function testChatChannel(
	channel: ChatChannel,
	values: Record<string, string | undefined>,
	sentBy: string
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		const notifier = chatNotifier(channel, values);
		if (!notifier) return { ok: false, error: 'the channel is not fully configured' };
		await withTimeout(
			notifier.notify({
				key: 'test',
				title: 'Test alert',
				detail: `This is a test alert from Yoal, sent by ${sentBy}. Real alerts look like this.`,
				severity: 'info'
			}),
			15_000
		);
		return { ok: true };
	} catch (error) {
		return { ok: false, error: errorMessage(error).slice(0, 300) };
	}
}

/** Checks the credentials against Twilio's account endpoint: free, and nothing is sent. */
export async function testTwilio(
	options: TwilioOptions
): Promise<{ ok: true; account: string } | { ok: false; error: string }> {
	try {
		const account = await withTimeout(new TwilioSmsTransport(options).verify(), 15_000);
		return { ok: true, account: account.friendlyName };
	} catch (error) {
		return { ok: false, error: errorMessage(error).slice(0, 300) };
	}
}

/** Sends one real (billed) test SMS to each number. */
export async function testSms(
	options: TwilioOptions,
	to: string[]
): Promise<{ ok: true } | { ok: false; error: string }> {
	try {
		await withTimeout(
			new SmsNotifier(new TwilioSmsTransport(options), to).notify({
				title: 'Test alert',
				detail: 'Yoal can text you. Real alerts look like this.',
				severity: 'info'
			}),
			20_000
		);
		return { ok: true };
	} catch (error) {
		return { ok: false, error: errorMessage(error).slice(0, 300) };
	}
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms)
		)
	]);
}
