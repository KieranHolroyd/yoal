import { USAGE_METRIC_MAX } from '@yoal/contracts';

/**
 * The collector's own intake (docs/USAGE-ANALYTICS.md "The collector", D526).
 *
 * The sender's `usagePingSchema` stays strict: that is what keeps an install from sending
 * something by accident. The collector does not copy it. A copy freezes one release's lists of
 * feature flags and metrics into the bundle, and a newer install's ping is then refused whole
 * (every ping from 19 November 2026 was, for `features: [..., "AI"]`). Instead the collector
 * checks shape and bounds, never membership:
 *
 * - The identity fields (`v`, `id`, `installId`, `sentAt`) must be well formed, or the ping is
 *   refused. `version`, `os` and `arch` fall back to `unknown`/`other` when malformed.
 * - Every other top-level field is a group of counters, in one of three shapes: a list of names
 *   (`features`), a map of name to count (`metrics`), or a map of name to a small flat map of
 *   counts (`pages`). A group in any other shape is dropped and noted in the log by its name.
 * - Names match {@link NAME_PATTERN}; counts are integers from 0 to `USAGE_METRIC_MAX`. Entries
 *   that break a rule are dropped one by one, so one odd name never costs the rest of the ping.
 *
 * There is no way to store free text: string values are never kept, only names, and a name is a
 * short slug that is not an address or a long hex id.
 */

/** A counter name: letters, digits, `.`, `-`, `_`, starting with a letter or digit, 1–48 long. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
export const NAME_MAX_LENGTH = 48;

/** Most groups one ping may carry (besides the identity fields). */
export const MAX_GROUPS = 24;
/** Most entries one group may carry in one ping. */
export const MAX_ENTRIES = 200;
/** Most counts inside one record (`{ opens30d, days30d }`). */
export const MAX_RECORD_FIELDS = 8;

/** The fields that are not groups. */
export const IDENTITY_FIELDS = ['v', 'id', 'installId', 'sentAt', 'version', 'os', 'arch'] as const;

const PING_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const INSTALL_ID_PATTERN = /^[0-9a-f]{32}$/;
/** A release: `0.23.9`, `0.24.0-canary.3`, `1.0.0+build.5`. */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/;
/** An IPv4 address, written with dots or dashes. Never a counter name. */
const IPV4_LIKE = /^\d{1,3}([.-]\d{1,3}){3}$/;
/** A long run of hex: an id or a hash, never a counter name. */
const HEX_ID_LIKE = /[0-9a-f]{24,}/i;

/** The three group shapes. */
export type GroupKind = 'list' | 'counts' | 'records';

export type Group =
	| { kind: 'list'; names: string[] }
	| { kind: 'counts'; values: Record<string, number> }
	| { kind: 'records'; values: Record<string, Record<string, number>> };

/** A ping as the collector stores it. */
export interface StoredPing {
	v: number;
	id: string;
	installId: string;
	sentAt: string;
	version: string;
	os: string;
	arch: string;
	groups: Record<string, Group>;
}

export type IngestResult =
	| { ok: true; ping: StoredPing; dropped: string[] }
	| { ok: false; field: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a name the collector may store. */
export function isCounterName(name: unknown): name is string {
	return typeof name === 'string' && NAME_PATTERN.test(name) && !IPV4_LIKE.test(name) && !HEX_ID_LIKE.test(name);
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= USAGE_METRIC_MAX;
}

/** The group's name in a log line: itself when it is a valid name, otherwise a placeholder. */
function logName(name: string): string {
	return isCounterName(name) ? name : '(a field with an invalid name)';
}

function readGroup(name: string, value: unknown, dropped: string[]): Group | null {
	if (Array.isArray(value)) {
		const names = new Set<string>();
		let bad = 0;
		for (const entry of value) {
			if (isCounterName(entry) && names.size < MAX_ENTRIES) names.add(entry);
			else bad += 1;
		}
		if (bad > 0) dropped.push(`${name}: ${bad} ${bad === 1 ? 'entry' : 'entries'}`);
		return { kind: 'list', names: [...names].sort() };
	}
	if (!isPlainObject(value)) {
		dropped.push(`${name} (not a list or a map)`);
		return null;
	}
	const entries = Object.entries(value);
	// An empty map still says "this install reports the group, with nothing in it", which matters
	// for `pages`: a sender with no pages opened is reporting, not silent.
	const kind: GroupKind = entries.some(([, entry]) => isPlainObject(entry)) ? 'records' : 'counts';
	let bad = 0;
	let kept = 0;
	if (kind === 'counts') {
		const values: Record<string, number> = {};
		for (const [key, entry] of entries) {
			if (kept < MAX_ENTRIES && isCounterName(key) && isCount(entry)) {
				values[key] = entry;
				kept += 1;
			} else bad += 1;
		}
		if (bad > 0) dropped.push(`${name}: ${bad} ${bad === 1 ? 'entry' : 'entries'}`);
		return { kind, values };
	}
	const values: Record<string, Record<string, number>> = {};
	for (const [key, entry] of entries) {
		if (kept >= MAX_ENTRIES || !isCounterName(key) || !isPlainObject(entry)) {
			bad += 1;
			continue;
		}
		const fields = Object.entries(entry);
		const record: Record<string, number> = {};
		let fieldCount = 0;
		let badField = false;
		for (const [field, count] of fields) {
			if (fieldCount < MAX_RECORD_FIELDS && isCounterName(field) && isCount(count)) {
				record[field] = count;
				fieldCount += 1;
			} else badField = true;
		}
		if (badField) bad += 1;
		if (fieldCount === 0) continue;
		values[key] = record;
		kept += 1;
	}
	if (bad > 0) dropped.push(`${name}: ${bad} ${bad === 1 ? 'entry' : 'entries'}`);
	return { kind, values };
}

/**
 * Read a parsed JSON body into a stored ping. Refuses only a body that is not an object or has a
 * malformed identity field; everything else is kept as far as it fits the rules and the rest is
 * listed in `dropped` (field names and counts only, never values).
 */
export function readPing(raw: unknown): IngestResult {
	if (!isPlainObject(raw)) return { ok: false, field: 'body' };
	const v = raw.v;
	if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000) return { ok: false, field: 'v' };
	if (typeof raw.id !== 'string' || !PING_ID_PATTERN.test(raw.id)) return { ok: false, field: 'id' };
	if (typeof raw.installId !== 'string' || !INSTALL_ID_PATTERN.test(raw.installId)) return { ok: false, field: 'installId' };
	if (typeof raw.sentAt !== 'string' || raw.sentAt.length > 40 || !Number.isFinite(Date.parse(raw.sentAt)))
		return { ok: false, field: 'sentAt' };

	const dropped: string[] = [];
	const label = (field: 'version' | 'os' | 'arch', pattern: RegExp, fallback: string): string => {
		const value = raw[field];
		if (typeof value === 'string' && pattern.test(value.trim())) return value.trim();
		dropped.push(`${field} (malformed)`);
		return fallback;
	};
	const version = label('version', VERSION_PATTERN, 'unknown');
	const os = label('os', /^[a-z0-9]{1,16}$/, 'other');
	const arch = label('arch', /^[a-z0-9_]{1,16}$/, 'other');

	const groups: Record<string, Group> = {};
	let groupCount = 0;
	for (const [name, value] of Object.entries(raw)) {
		if ((IDENTITY_FIELDS as readonly string[]).includes(name)) continue;
		if (!isCounterName(name)) {
			dropped.push(logName(name));
			continue;
		}
		if (groupCount >= MAX_GROUPS) {
			dropped.push(`${name} (too many groups)`);
			continue;
		}
		const group = readGroup(name, value, dropped);
		if (!group) continue;
		groups[name] = group;
		groupCount += 1;
	}

	return {
		ok: true,
		ping: { v, id: raw.id, installId: raw.installId, sentAt: new Date(Date.parse(raw.sentAt)).toISOString(), version, os, arch, groups },
		dropped
	};
}

/** A stored payload from before D526 had the groups at the top level; read both. */
export function readStoredPayload(json: string): StoredPing | null {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		return null;
	}
	if (isPlainObject(raw) && isPlainObject(raw.groups) && typeof raw.installId === 'string') return raw as unknown as StoredPing;
	const result = readPing(raw);
	return result.ok ? result.ping : null;
}
