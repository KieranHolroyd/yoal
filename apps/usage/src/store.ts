import type { Database } from 'bun:sqlite';
import { FEATURE_FLAGS, usageCapabilityKeys, usageMetricKeys, usagePageKeys } from '@yoal/contracts';
import { readPing, readStoredPayload, type Group, type GroupKind, type StoredPing } from './ingest.ts';

/**
 * The collector's storage (docs/USAGE-ANALYTICS.md, D526).
 *
 * `installs` is one row per anonymous install with its latest hardware facts and a ping counter.
 * `pings` keeps each accepted ping (identity plus its groups of counters, see `ingest.ts`) for the
 * retention window, so a question asked later can still be answered from what arrived. A ping id
 * is unique, so a sender retrying after a timeout does not double-count.
 *
 * Names are data. `counter_groups` and `counter_names` are the catalogue of every group and name
 * that has arrived, and the stats view is driven by it: a feature flag, metric, page or whole group
 * nobody has defined yet is shown the day it first arrives. The catalogue is also the guard against
 * a junk sender: a group holds at most {@link MAX_NAMES_PER_GROUP} names and there are at most
 * {@link MAX_GROUPS_TOTAL} groups. Names the contract defines are always accepted, and entries
 * not seen for the retention window are pruned, which frees room again.
 */

/** Distinct names one group may hold (contract names do not count against it). */
export const MAX_NAMES_PER_GROUP = 400;
/** Distinct groups the collector keeps (contract groups do not count against it). */
export const MAX_GROUPS_TOTAL = 48;

/** Groups the contract defines, with their shape. Others take the shape they first arrive in. */
export const KNOWN_GROUPS: Record<string, { kind: GroupKind; names: readonly string[] }> = {
	metrics: { kind: 'counts', names: usageMetricKeys },
	features: { kind: 'list', names: Object.keys(FEATURE_FLAGS) },
	capabilities: { kind: 'list', names: usageCapabilityKeys },
	pages: { kind: 'records', names: usagePageKeys }
};

/** One name in a list group: how many reporting installs have it. */
export interface ListItem {
	name: string;
	installs: number;
	/** Defined by the contract this collector was built with. */
	known: boolean;
}

/** One name in a counts group, over the installs that sent it. */
export interface CountItem extends ListItem {
	total: number;
	average: number;
	median: number;
}

/** One name in a records group: per field, the total and the median over installs that sent it. */
export interface RecordItem extends ListItem {
	fields: Record<string, { total: number; median: number }>;
}

export type GroupStats =
	| { name: string; kind: 'list'; reporting: number; items: ListItem[] }
	| { name: string; kind: 'counts'; reporting: number; items: CountItem[] }
	| { name: string; kind: 'records'; reporting: number; fields: string[]; items: RecordItem[] };

/** Dashboard pages (`pages`), for the "Pages opened" view. */
export interface PageStats {
	/** Installs whose latest ping carries `pages`. Others are "not reporting", never zero. */
	reporting: number;
	/** Opened at least once by a reporting install, most installs first. */
	opened: Array<{ name: string; installs: number; opens: number; medianDays: number; known: boolean }>;
	/** Contract page keys no reporting install opened. Empty while nobody reports. */
	unopened: string[];
}

export interface UsageStats {
	days: number;
	generatedAt: string;
	installs: { total: number; active7d: number; active30d: number };
	pings: { total: number; inWindow: number; last24h: number };
	versions: Array<{ name: string; installs: number }>;
	os: Array<{ name: string; installs: number }>;
	arch: Array<{ name: string; installs: number }>;
	/** Every group that has arrived, contract groups first. */
	groups: GroupStats[];
	pages: PageStats;
	/** The `metrics` group in the shape scripts used before D526. */
	metrics: Record<string, { installs: number; total: number; average: number; median: number }>;
	/** The `features` and `capabilities` groups in the shape scripts used before D526. */
	features: Array<{ name: string; installs: number }>;
	capabilities: Array<{ name: string; installs: number }>;
}

/** One UTC day of the time series. */
export interface UsageDay {
	/** `YYYY-MM-DD`, UTC. */
	day: string;
	/** Installs that pinged that day. */
	activeInstalls: number;
	/** Installs seen for the first time that day. */
	newInstalls: number;
	pings: number;
}

/** One install as the operator sees it. The id is a prefix: enough to tell installs apart. */
export interface UsageInstallRow {
	id: string;
	firstSeenAt: string;
	lastSeenAt: string;
	firstVersion: string;
	lastVersion: string;
	os: string;
	arch: string;
	pings: number;
	/** A few headline counts from the install's latest ping. */
	nodes: number | null;
	projects: number | null;
	users: number | null;
	features: number | null;
}

export interface UsageInstallPage {
	total: number;
	rows: UsageInstallRow[];
}

export const INSTALL_ID_HINT_LENGTH = 12;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** `PRAGMA user_version` once the D526 migration has run. */
const SCHEMA_VERSION = 1;

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const value = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
	return Math.round(value * 10) / 10;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function byInstalls<T extends { name: string; installs: number }>(a: T, b: T): number {
	return b.installs - a.installs || a.name.localeCompare(b.name);
}

/** An empty map arrives as `counts`; it fits a `records` group just as well. */
function fitKind(group: Group, expected: GroupKind | undefined): Group | null {
	if (!expected || group.kind === expected) return group;
	if (group.kind !== 'list' && expected !== 'list' && Object.keys(group.values).length === 0)
		return expected === 'records' ? { kind: 'records', values: {} } : { kind: 'counts', values: {} };
	return null;
}

function groupNames(group: Group): string[] {
	return group.kind === 'list' ? group.names : Object.keys(group.values);
}

export class UsageStore {
	/** Bumped on every write, so the memoised latest-payload read is never served across a write. */
	private writeVersion = 0;
	private latestMemo: { key: string; pings: StoredPing[] } | null = null;

	constructor(
		private readonly db: Database,
		private readonly retentionDays = 400,
		private readonly log: (message: string) => void = () => {}
	) {
		this.migrate();
	}

	private migrate(): void {
		this.db.run(`
			CREATE TABLE IF NOT EXISTS installs (
				install_id TEXT PRIMARY KEY,
				first_seen_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL,
				first_version TEXT NOT NULL,
				last_version TEXT NOT NULL,
				os TEXT NOT NULL,
				arch TEXT NOT NULL,
				pings INTEGER NOT NULL DEFAULT 0
			)
		`);
		this.db.run(`
			CREATE TABLE IF NOT EXISTS pings (
				id TEXT PRIMARY KEY,
				install_id TEXT NOT NULL,
				received_at INTEGER NOT NULL,
				sent_at INTEGER NOT NULL,
				version TEXT NOT NULL,
				payload_json TEXT NOT NULL
			)
		`);
		this.db.run('CREATE INDEX IF NOT EXISTS pings_install_idx ON pings (install_id, received_at)');
		this.db.run('CREATE INDEX IF NOT EXISTS pings_received_idx ON pings (received_at)');
		this.db.run(`
			CREATE TABLE IF NOT EXISTS counter_groups (
				group_name TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				first_seen_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL
			)
		`);
		this.db.run(`
			CREATE TABLE IF NOT EXISTS counter_names (
				group_name TEXT NOT NULL,
				name TEXT NOT NULL,
				first_seen_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL,
				PRIMARY KEY (group_name, name)
			)
		`);

		const version = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
		if (version >= SCHEMA_VERSION) return;
		// D526: rewrite every stored payload into the generic shape and fill the catalogue from it.
		// Pre-D526 payloads are valid input to the new intake, so nothing is lost; a row that does
		// not read is left exactly as it was (the stats reader skips it, as it always has).
		this.db.transaction(() => {
			const rows = this.db
				.query<{ id: string; received_at: number; payload_json: string }, []>('SELECT id, received_at, payload_json FROM pings ORDER BY received_at')
				.all();
			const update = this.db.query('UPDATE pings SET payload_json = ? WHERE id = ?');
			let migrated = 0;
			for (const row of rows) {
				const ping = readStoredPayload(row.payload_json);
				if (!ping) continue;
				update.run(JSON.stringify(ping), row.id);
				this.catalogue(ping, row.received_at);
				migrated += 1;
			}
			this.db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
			if (rows.length > 0) this.log(`migrated ${migrated} of ${rows.length} stored pings to the generic format`);
		})();
	}

	/**
	 * Admit a ping's groups and names against the catalogue caps, record what was admitted, and
	 * return the ping as it will be stored plus what the caps left out.
	 */
	private catalogue(ping: StoredPing, receivedAt: number): { ping: StoredPing; dropped: string[] } {
		const dropped: string[] = [];
		const groups: Record<string, Group> = {};
		const groupRow = this.db.query<{ kind: GroupKind }, [string]>('SELECT kind FROM counter_groups WHERE group_name = ?');
		const groupCount = this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM counter_groups');
		const nameCount = this.db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM counter_names WHERE group_name = ?');
		const nameRow = this.db.query<{ name: string }, [string, string]>('SELECT name FROM counter_names WHERE group_name = ? AND name = ?');
		const upsertGroup = this.db.query(
			`INSERT INTO counter_groups (group_name, kind, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(group_name) DO UPDATE SET last_seen_at = MAX(counter_groups.last_seen_at, excluded.last_seen_at)`
		);
		const upsertName = this.db.query(
			`INSERT INTO counter_names (group_name, name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT(group_name, name) DO UPDATE SET last_seen_at = MAX(counter_names.last_seen_at, excluded.last_seen_at)`
		);

		for (const [name, incoming] of Object.entries(ping.groups)) {
			const known = KNOWN_GROUPS[name];
			const existing = known?.kind ?? groupRow.get(name)?.kind;
			if (!existing && (groupCount.get()?.count ?? 0) >= MAX_GROUPS_TOTAL) {
				dropped.push(`${name} (the collector holds ${MAX_GROUPS_TOTAL} groups already)`);
				continue;
			}
			const group = fitKind(incoming, existing);
			if (!group) {
				dropped.push(`${name} (arrived as a ${incoming.kind}, stored as a ${existing})`);
				continue;
			}
			upsertGroup.run(name, group.kind, receivedAt, receivedAt);

			const knownNames = new Set(known?.names ?? []);
			let room = MAX_NAMES_PER_GROUP - (nameCount.get(name)?.count ?? 0);
			let refused = 0;
			const admit = (entry: string): boolean => {
				if (knownNames.has(entry) || nameRow.get(name, entry)) return true;
				if (room <= 0) {
					refused += 1;
					return false;
				}
				room -= 1;
				return true;
			};
			let kept: Group;
			if (group.kind === 'list') kept = { kind: 'list', names: group.names.filter(admit) };
			else if (group.kind === 'counts')
				kept = { kind: 'counts', values: Object.fromEntries(Object.entries(group.values).filter(([entry]) => admit(entry))) };
			else kept = { kind: 'records', values: Object.fromEntries(Object.entries(group.values).filter(([entry]) => admit(entry))) };
			if (refused > 0) dropped.push(`${name}: ${refused} new ${refused === 1 ? 'name' : 'names'} (group is full)`);
			for (const entry of groupNames(kept)) upsertName.run(name, entry, receivedAt, receivedAt);
			groups[name] = kept;
		}
		return { ping: { ...ping, groups }, dropped };
	}

	/**
	 * Store one ping read by `readPing`. `receivedAt` is the collector's clock, never the sender's:
	 * a misconfigured clock on an install must not hide it from the active-install counts.
	 */
	record(input: StoredPing, receivedAt: number): { stored: boolean; dropped: string[] } {
		return this.db.transaction(() => {
			// A retry is the same ping: it must not touch the catalogue, bump the install's counter or
			// move last_seen_at.
			if (this.db.query('SELECT 1 FROM pings WHERE id = ?').get(input.id)) return { stored: false, dropped: [] };
			const { ping, dropped } = this.catalogue(input, receivedAt);
			this.db
				.query('INSERT INTO pings (id, install_id, received_at, sent_at, version, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
				.run(ping.id, ping.installId, receivedAt, Date.parse(ping.sentAt), ping.version, JSON.stringify(ping));
			this.db
				.query(
					`INSERT INTO installs (install_id, first_seen_at, last_seen_at, first_version, last_version, os, arch, pings)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 1)
					 ON CONFLICT(install_id) DO UPDATE SET
						last_seen_at = excluded.last_seen_at,
						last_version = excluded.last_version,
						os = excluded.os,
						arch = excluded.arch,
						pings = installs.pings + 1`
				)
				.run(ping.installId, receivedAt, receivedAt, ping.version, ping.version, ping.os, ping.arch);
			this.prune(receivedAt);
			this.writeVersion += 1;
			return { stored: true, dropped };
		})();
	}

	/** Convenience for tests and scripts: read a raw body and store it. */
	recordRaw(raw: unknown, receivedAt: number): { stored: boolean; dropped: string[] } {
		const result = readPing(raw);
		if (!result.ok) throw new Error(`invalid ping: ${result.field}`);
		const stored = this.record(result.ping, receivedAt);
		return { stored: stored.stored, dropped: [...result.dropped, ...stored.dropped] };
	}

	/**
	 * Drop raw pings past the retention window, and catalogue entries nobody has sent since; the
	 * per-install latest state survives in `installs`.
	 */
	prune(now = Date.now()): number {
		const cutoff = now - this.retentionDays * DAY_MS;
		const changes = this.db.query('DELETE FROM pings WHERE received_at < ?').run(cutoff).changes;
		this.db.query('DELETE FROM counter_names WHERE last_seen_at < ?').run(cutoff);
		this.db.query('DELETE FROM counter_groups WHERE last_seen_at < ?').run(cutoff);
		if (changes > 0) this.writeVersion += 1;
		return changes;
	}

	/**
	 * Everyone's latest ping inside the window, for the stats view. One row per install.
	 * Memoised on (window, minute, write version): the parse of every install's payload is the cost
	 * of an overview load, and the window edge is only ever a minute stale.
	 */
	private latestPayloads(now: number, days: number): StoredPing[] {
		const key = `${days}:${Math.floor(now / MINUTE_MS)}:${this.writeVersion}`;
		if (this.latestMemo?.key === key) return this.latestMemo.pings;
		const pings = this.queryLatestPayloads(now, days);
		this.latestMemo = { key, pings };
		return pings;
	}

	private queryLatestPayloads(now: number, days: number): StoredPing[] {
		const since = now - days * DAY_MS;
		const rows = this.db
			.query<{ payload_json: string }, [number]>(
				`SELECT payload_json FROM pings p
				 WHERE p.received_at >= ?
				   AND p.received_at = (SELECT MAX(q.received_at) FROM pings q WHERE q.install_id = p.install_id)
				 GROUP BY p.install_id`
			)
			.all(since);
		const pings: StoredPing[] = [];
		for (const row of rows) {
			// A row that no longer reads is skipped, never fatal.
			const ping = readStoredPayload(row.payload_json);
			if (ping) pings.push(ping);
		}
		return pings;
	}

	private count(sql: string, ...params: Array<string | number>): number {
		return this.db.query<{ count: number }, Array<string | number>>(sql).get(...params)?.count ?? 0;
	}

	/** Daily active and new installs and ping counts for the last `days` UTC days, oldest first. */
	daily(now = Date.now(), days = 30): UsageDay[] {
		const today = Math.floor(now / DAY_MS);
		const first = today - days + 1;
		const since = first * DAY_MS;
		const active = new Map<number, { installs: number; pings: number }>();
		for (const row of this.db
			.query<{ d: number; installs: number; pings: number }, [number]>(
				`SELECT CAST(received_at / ${DAY_MS} AS INTEGER) AS d, COUNT(DISTINCT install_id) AS installs, COUNT(*) AS pings
				 FROM pings WHERE received_at >= ? GROUP BY d`
			)
			.all(since))
			active.set(row.d, { installs: row.installs, pings: row.pings });
		const fresh = new Map<number, number>();
		for (const row of this.db
			.query<{ d: number; installs: number }, [number]>(
				`SELECT CAST(first_seen_at / ${DAY_MS} AS INTEGER) AS d, COUNT(*) AS installs FROM installs WHERE first_seen_at >= ? GROUP BY d`
			)
			.all(since))
			fresh.set(row.d, row.installs);
		const series: UsageDay[] = [];
		for (let d = first; d <= today; d++)
			series.push({
				day: new Date(d * DAY_MS).toISOString().slice(0, 10),
				activeInstalls: active.get(d)?.installs ?? 0,
				newInstalls: fresh.get(d) ?? 0,
				pings: active.get(d)?.pings ?? 0
			});
		return series;
	}

	/** Installs, most recently seen first, with headline counts from each one's latest ping. */
	installs(options: { limit?: number; offset?: number; version?: string | null } = {}): UsageInstallPage {
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
		const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
		const where = options.version ? 'WHERE i.last_version = ?' : '';
		const params: Array<string | number> = options.version ? [options.version] : [];
		const total = this.count(`SELECT COUNT(*) AS count FROM installs i ${where}`, ...params);
		const rows = this.db
			.query<
				{
					install_id: string;
					first_seen_at: number;
					last_seen_at: number;
					first_version: string;
					last_version: string;
					os: string;
					arch: string;
					pings: number;
					payload_json: string | null;
				},
				Array<string | number>
			>(
				`SELECT i.*, (
					SELECT p.payload_json FROM pings p WHERE p.install_id = i.install_id ORDER BY p.received_at DESC LIMIT 1
				 ) AS payload_json
				 FROM installs i ${where}
				 ORDER BY i.last_seen_at DESC, i.install_id
				 LIMIT ? OFFSET ?`
			)
			.all(...params, limit, offset);
		return {
			total,
			rows: rows.map((row) => {
				const latest = row.payload_json ? readStoredPayload(row.payload_json) : null;
				const metrics = latest?.groups.metrics;
				const metric = (name: string) => (metrics?.kind === 'counts' ? (metrics.values[name] ?? null) : null);
				const features = latest?.groups.features;
				return {
					id: row.install_id.slice(0, INSTALL_ID_HINT_LENGTH),
					firstSeenAt: new Date(row.first_seen_at).toISOString(),
					lastSeenAt: new Date(row.last_seen_at).toISOString(),
					firstVersion: row.first_version,
					lastVersion: row.last_version,
					os: row.os,
					arch: row.arch,
					pings: row.pings,
					nodes: metric('nodes'),
					projects: metric('projects'),
					users: metric('users'),
					features: features?.kind === 'list' ? features.names.length : null
				};
			})
		};
	}

	/** Top versions among installs seen in the window. The dashboard's version filter uses the same list. */
	versionCounts(now = Date.now(), days = 30): Array<{ name: string; installs: number }> {
		const since = now - days * DAY_MS;
		return this.db
			.query<{ name: string; installs: number }, [number]>(
				`SELECT last_version AS name, COUNT(*) AS installs FROM installs WHERE last_seen_at >= ? GROUP BY last_version ORDER BY installs DESC, name LIMIT 20`
			)
			.all(since);
	}

	/** Every catalogued group with its kind, contract groups first. */
	private catalogueGroups(): Array<{ name: string; kind: GroupKind }> {
		const rows = this.db.query<{ group_name: string; kind: GroupKind }, []>('SELECT group_name, kind FROM counter_groups ORDER BY group_name').all();
		const order = Object.keys(KNOWN_GROUPS);
		const all = new Map<string, GroupKind>(order.map((name) => [name, KNOWN_GROUPS[name]!.kind]));
		for (const row of rows) if (!all.has(row.group_name)) all.set(row.group_name, row.kind);
		return [...all].map(([name, kind]) => ({ name, kind }));
	}

	/** Aggregate one group over each install's latest ping. */
	private groupStats(name: string, kind: GroupKind, payloads: StoredPing[]): GroupStats {
		const knownNames = new Set(KNOWN_GROUPS[name]?.names ?? []);
		const present = payloads.map((ping) => ping.groups[name]).filter((group): group is Group => group !== undefined && group.kind === kind);
		const reporting = present.length;

		if (kind === 'list') {
			// Contract names are listed even at zero: "nobody turns this on" is an answer too.
			const counts = new Map<string, number>([...knownNames].map((entry) => [entry, 0]));
			for (const group of present) for (const entry of groupNames(group)) counts.set(entry, (counts.get(entry) ?? 0) + 1);
			const items = [...counts].map(([entry, installs]) => ({ name: entry, installs, known: knownNames.has(entry) })).sort(byInstalls);
			return { name, kind, reporting, items };
		}

		if (kind === 'counts') {
			const values = new Map<string, number[]>([...knownNames].map((entry) => [entry, []]));
			for (const group of present) {
				if (group.kind !== 'counts') continue;
				for (const [entry, value] of Object.entries(group.values)) {
					const list = values.get(entry) ?? [];
					list.push(value);
					values.set(entry, list);
				}
			}
			const items: CountItem[] = [...values].map(([entry, list]) => {
				const total = list.reduce((sum, value) => sum + value, 0);
				return {
					name: entry,
					installs: list.length,
					known: knownNames.has(entry),
					total,
					average: list.length > 0 ? round1(total / list.length) : 0,
					median: median(list)
				};
			});
			// Contract metrics keep the contract's order, the order the sender lists them in; new
			// ones follow by name.
			const order = [...knownNames];
			items.sort((a, b) => {
				const ai = order.indexOf(a.name);
				const bi = order.indexOf(b.name);
				if (ai !== -1 || bi !== -1) return (ai === -1 ? Infinity : ai) - (bi === -1 ? Infinity : bi);
				return a.name.localeCompare(b.name);
			});
			return { name, kind, reporting, items };
		}

		const perName = new Map<string, Map<string, number[]>>();
		const fields = new Set<string>();
		for (const group of present) {
			if (group.kind !== 'records') continue;
			for (const [entry, record] of Object.entries(group.values)) {
				const byField = perName.get(entry) ?? new Map<string, number[]>();
				for (const [field, value] of Object.entries(record)) {
					fields.add(field);
					const list = byField.get(field) ?? [];
					list.push(value);
					byField.set(field, list);
				}
				perName.set(entry, byField);
			}
		}
		const installsFor = (entry: string) => present.filter((group) => group.kind === 'records' && entry in group.values).length;
		const items: RecordItem[] = [...perName].map(([entry, byField]) => ({
			name: entry,
			installs: installsFor(entry),
			known: knownNames.has(entry),
			fields: Object.fromEntries(
				[...byField].map(([field, list]) => [field, { total: list.reduce((sum, value) => sum + value, 0), median: median(list) }])
			)
		}));
		items.sort(byInstalls);
		return { name, kind, reporting, fields: [...fields].sort(), items };
	}

	stats(now = Date.now(), days = 30): UsageStats {
		const since = now - days * DAY_MS;
		const payloads = this.latestPayloads(now, days);
		const groups = this.catalogueGroups().map(({ name, kind }) => this.groupStats(name, kind, payloads));
		const find = (name: string) => groups.find((group) => group.name === name);

		const metricsGroup = find('metrics');
		const metrics: UsageStats['metrics'] = {};
		if (metricsGroup?.kind === 'counts')
			for (const item of metricsGroup.items) metrics[item.name] = { installs: item.installs, total: item.total, average: item.average, median: item.median };
		const names = (group: GroupStats | undefined) => (group?.kind === 'list' ? group.items.map(({ name, installs }) => ({ name, installs })) : []);

		const pagesGroup = find('pages');
		const pages: PageStats = { reporting: 0, opened: [], unopened: [] };
		if (pagesGroup?.kind === 'records') {
			pages.reporting = pagesGroup.reporting;
			pages.opened = pagesGroup.items
				// The sender lists only pages opened at least once; a zero entry is not an opening.
				.filter((item) => (item.fields.opens30d?.total ?? 0) > 0)
				.map((item) => ({
					name: item.name,
					installs: item.installs,
					opens: item.fields.opens30d?.total ?? 0,
					medianDays: item.fields.days30d?.median ?? 0,
					known: item.known
				}));
			const opened = new Set(pages.opened.map((item) => item.name));
			if (pages.reporting > 0) pages.unopened = usagePageKeys.filter((key) => !opened.has(key));
		}

		const installs = this.count('SELECT COUNT(*) AS count FROM installs');
		const active7d = this.count('SELECT COUNT(*) AS count FROM installs WHERE last_seen_at >= ?', now - 7 * DAY_MS);
		const active30d = this.count('SELECT COUNT(*) AS count FROM installs WHERE last_seen_at >= ?', now - 30 * DAY_MS);

		const grouped = (column: 'last_version' | 'os' | 'arch') =>
			this.db
				.query<{ name: string; installs: number }, [number]>(
					`SELECT ${column} AS name, COUNT(*) AS installs FROM installs WHERE last_seen_at >= ? GROUP BY ${column} ORDER BY installs DESC, name`
				)
				.all(since);

		return {
			days,
			generatedAt: new Date(now).toISOString(),
			installs: { total: installs, active7d, active30d },
			pings: {
				total: this.count('SELECT COUNT(*) AS count FROM pings'),
				inWindow: this.count('SELECT COUNT(*) AS count FROM pings WHERE received_at >= ?', since),
				last24h: this.count('SELECT COUNT(*) AS count FROM pings WHERE received_at >= ?', now - DAY_MS)
			},
			versions: this.versionCounts(now, days),
			os: grouped('os'),
			arch: grouped('arch'),
			groups,
			pages,
			metrics,
			features: names(find('features')),
			capabilities: names(find('capabilities'))
		};
	}
}
