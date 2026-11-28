import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { platformManagedEnvKeys } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { canonicalJson, controlConfigDigest } from './control-enrolment.ts';

/**
 * Dashboard settings on every control-plane host (HA-PLAN W9; docs/OPS.md §4.3).
 *
 * A dashboard change writes `yoal.env` on the host that serves it. A warm standby has its own
 * `yoal.env`, delivered once at enrolment, so without this it would drift: a promoted standby would
 * run with old settings, and its promotion evidence (the config digest) would no longer match.
 *
 * So the primary records the dashboard-managed keys it runs with in the `settings` table, sealed
 * with the platform key, and the database carries the record to every standby with its replica.
 * Each standby compares the record with its own environment and asks its own root helper to apply
 * the difference (`sync` action), which restarts that standby's control plane. The record also
 * carries the primary's control-config digest, which is what a promotion now checks against.
 */

export const PLATFORM_ENV_KEY = 'platform:env';
const KEY_ORG = 'platform';
/** The GCS service-account key travels with the record; the helper writes it to its file. */
const GCS_CREDENTIALS = '@gcs-credentials';

/** Every key the dashboard can set in yoal.env, plus the platform object store's. Not domains. */
export const managedEnvKeys = platformManagedEnvKeys;

export interface PlatformEnvSnapshot {
	values: Record<string, string>;
	/** The GCS key file's content, when the store uses one. */
	gcsCredentials: string | null;
	/** Of `values` + `gcsCredentials`: equal on every host that runs the same settings. */
	digest: string;
	/** `controlConfigDigest` of the primary's environment, for promotion evidence. */
	configDigest: string;
}

interface StoredRecord {
	sealed: string;
	digest: string;
	configDigest: string;
	nodeId: string;
	updatedAt: number;
}

/** The managed part of an environment, as the primary would record it. */
export function platformEnvSnapshot(env: Record<string, string | undefined>, readFile: (path: string) => string | null = safeRead): PlatformEnvSnapshot {
	const values: Record<string, string> = {};
	for (const key of managedEnvKeys()) {
		const value = env[key];
		if (value !== undefined && value !== '') values[key] = value;
	}
	const gcsFile = values.YOAL_GCS_CREDENTIALS_FILE;
	const gcsCredentials = gcsFile ? readFile(gcsFile) : null;
	const digest = createHash('sha256')
		.update(canonicalJson({ ...values, ...(gcsCredentials ? { [GCS_CREDENTIALS]: gcsCredentials } : {}) }))
		.digest('hex');
	return { values, gcsCredentials, digest, configDigest: controlConfigDigest(env) };
}

function safeRead(path: string): string | null {
	try {
		return existsSync(path) ? readFileSync(path, 'utf8') : null;
	} catch {
		return null;
	}
}

/** Primary: store what this host runs with. Returns true when the record changed. */
export function recordPlatformEnv(ctx: Pick<CoreContext, 'sqlite' | 'secrets' | 'now'>, env: Record<string, string | undefined>, nodeId: string): boolean {
	const snapshot = platformEnvSnapshot(env);
	const current = readStored(ctx);
	if (current?.digest === snapshot.digest && current.configDigest === snapshot.configDigest) return false;
	const record: StoredRecord = {
		sealed: ctx.secrets.seal(KEY_ORG, JSON.stringify({ values: snapshot.values, gcsCredentials: snapshot.gcsCredentials })),
		digest: snapshot.digest,
		configDigest: snapshot.configDigest,
		nodeId,
		updatedAt: ctx.now(),
	};
	ctx.sqlite.run(
		'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
		[PLATFORM_ENV_KEY, JSON.stringify(record), record.updatedAt],
	);
	return true;
}

function readStored(ctx: Pick<CoreContext, 'sqlite'>): StoredRecord | null {
	const row = ctx.sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(PLATFORM_ENV_KEY);
	if (!row) return null;
	try {
		const parsed = JSON.parse(row.value) as Partial<StoredRecord>;
		return typeof parsed.sealed === 'string' && typeof parsed.digest === 'string' && typeof parsed.configDigest === 'string'
			? (parsed as StoredRecord)
			: null;
	} catch {
		return null;
	}
}

/** The primary's recorded settings, opened; null when none was recorded yet. */
export function readPlatformEnv(ctx: Pick<CoreContext, 'sqlite' | 'secrets'>): (PlatformEnvSnapshot & { nodeId: string; updatedAt: number }) | null {
	const stored = readStored(ctx);
	if (!stored) return null;
	try {
		const opened = JSON.parse(ctx.secrets.open(KEY_ORG, stored.sealed)) as { values: Record<string, string>; gcsCredentials: string | null };
		return { values: opened.values, gcsCredentials: opened.gcsCredentials, digest: stored.digest, configDigest: stored.configDigest, nodeId: stored.nodeId, updatedAt: stored.updatedAt };
	} catch {
		return null;
	}
}

/** The digest the record names, without opening it (promotion evidence). */
export function recordedConfigDigest(ctx: Pick<CoreContext, 'sqlite'>): string | null {
	return readStored(ctx)?.configDigest ?? null;
}

export interface PlatformEnvChange {
	set: Record<string, string>;
	unset: string[];
	gcsCredentials: string | null;
	/** The record's digest: a host that applied it reports the same. */
	digest: string;
}

/** What a standby must change to match the record; null when it already does. */
export function platformEnvChange(
	record: PlatformEnvSnapshot,
	env: Record<string, string | undefined>,
	readFile: (path: string) => string | null = safeRead,
): PlatformEnvChange | null {
	const mine = platformEnvSnapshot(env, readFile);
	if (mine.digest === record.digest) return null;
	const set: Record<string, string> = {};
	const unset: string[] = [];
	for (const key of managedEnvKeys()) {
		const want = record.values[key];
		const have = mine.values[key];
		if (want === undefined) {
			if (have !== undefined) unset.push(key);
		} else if (want !== have) set[key] = want;
	}
	const gcsChanged = record.gcsCredentials !== mine.gcsCredentials;
	return { set, unset, gcsCredentials: gcsChanged ? record.gcsCredentials : null, digest: record.digest };
}
