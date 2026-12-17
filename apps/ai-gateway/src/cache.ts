import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import type { AiGatewayAlias, AiTask } from '@yoal/contracts';

/**
 * Opt-in exact-match response cache for `apps/ai-gateway` (docs/AI.md §7.4.2, D506).
 *
 * - Per-alias opt-in (`alias.cache.enabled` + `alias.cache.ttlSeconds`, off by default).
 * - Caches only deterministic, non-streaming requests (`temperature: 0`, or integer `seed` where
 *   the target honours it; no tools/functions with side effects; embeddings and rerank).
 * - Strictly isolated per organisation: `orgId` is both hashed into the digest and prefixed onto
 *   the storage key (`${orgId}:${hash}`), and verified on every read.
 * - Bounded in-memory LRU with a byte cap, plus an optional backing store (such as the bundled
 *   SQLite store) for persistence across restarts or sharing on a host.
 */

export const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_CACHE_MAX_ENTRIES = 10_000;
/** SQLite LRU recency is refreshed at most once per this many ms per entry. */
const LRU_TOUCH_INTERVAL_MS = 60_000;
/** Minimum gap between full expiry sweeps of the in-memory cache (see `putInMemory`). */
const PURGE_EXPIRED_INTERVAL_MS = 1_000;

const CACHEABLE_PATHS = new Set([
	'/v1/chat/completions',
	'/v1/completions',
	'/v1/responses',
	'/v1/embeddings',
	'/v1/rerank',
]);

const NON_SEMANTIC_KEYS = new Set(['model', 'stream', 'stream_options', 'user']);

export interface CacheTargetDescriptor {
	kind: 'local' | 'provider';
	protocol?: string;
	providerKind?: string;
	routeName: string;
}

export interface CachedResponseEntry {
	orgId: string;
	aliasId: string;
	hash: string;
	status: number;
	contentType: string;
	body: Uint8Array;
	routeName: string;
	provider?: string;
	createdAt: number;
	expiresAt: number;
	bytes: number;
}

export interface ResponseCacheBackingStore {
	get(orgId: string, hash: string, now: number): CachedResponseEntry | null | Promise<CachedResponseEntry | null>;
	set(entry: CachedResponseEntry): void | Promise<void>;
	deleteByAlias(orgId: string, aliasId: string): void | Promise<void>;
	clear(): void | Promise<void>;
	close?(): void;
}

export interface GatewayResponseCacheOptions {
	maxBytes?: number;
	maxEntryBytes?: number;
	maxEntries?: number;
	now?: () => number;
	backingStore?: ResponseCacheBackingStore;
}

/** Whether the upstream target actually forwards and honours the OpenAI `seed` parameter. */
export function targetHonoursSeed(target: CacheTargetDescriptor): boolean {
	if (target.kind === 'provider') {
		// Anthropic Messages has no `seed` parameter; `openAiToAnthropicRequest` drops it.
		return target.providerKind === 'openai-compatible';
	}
	return target.protocol === 'openai';
}

/** Refuse caching requests that declare tools/functions which can trigger side effects. */
export function hasToolsWithSideEffects(body: Record<string, unknown>): boolean {
	if (Array.isArray(body.tools) && body.tools.length > 0) return true;
	if (Array.isArray(body.functions) && body.functions.length > 0) return true;
	if (body.tool_choice !== undefined && body.tool_choice !== 'none' && body.tool_choice !== 'auto') {
		return true;
	}
	if (body.function_call !== undefined && body.function_call !== 'none') {
		return true;
	}
	return false;
}

/** Defense-in-depth check on the upstream response body so tool calls are never cached. */
export function responseHasToolCalls(bodyBytes: Uint8Array, contentType: string): boolean {
	if (!contentType.toLowerCase().includes('json')) return false;
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
	} catch {
		return false;
	}
	if (Array.isArray(parsed.choices)) {
		for (const choice of parsed.choices) {
			if (typeof choice !== 'object' || choice === null) continue;
			const c = choice as {
				finish_reason?: unknown;
				message?: { tool_calls?: unknown; function_call?: unknown };
			};
			if (c.finish_reason === 'tool_calls' || c.finish_reason === 'function_call') return true;
			if (Array.isArray(c.message?.tool_calls) && c.message.tool_calls.length > 0) return true;
			if (c.message?.function_call) return true;
		}
	}
	if (Array.isArray(parsed.output)) {
		for (const item of parsed.output) {
			if (typeof item !== 'object' || item === null) continue;
			const t = (item as { type?: unknown }).type;
			if (t === 'function_call' || t === 'tool_call') return true;
		}
	}
	return false;
}

/** Whether a request is deterministic for a specific target. */
export function isTargetDeterministic(
	path: string,
	task: AiTask,
	body: Record<string, unknown>,
	target: CacheTargetDescriptor,
): boolean {
	if (!CACHEABLE_PATHS.has(path)) return false;
	if (body.stream === true) return false;
	if (task === 'embed' || task === 'rerank') return true;
	if (task !== 'chat') return false;
	if (hasToolsWithSideEffects(body)) return false;

	const isTempZero = typeof body.temperature === 'number' && body.temperature === 0;
	if (isTempZero) return true;

	const hasIntegerSeed = typeof body.seed === 'number' && Number.isInteger(body.seed);
	if (hasIntegerSeed && targetHonoursSeed(target)) return true;

	return false;
}

export type CacheEligibilityResult =
	| { eligible: true; ttlMs: number }
	| { eligible: false };

/**
 * Determine whether an incoming request to an alias may be looked up in the exact-match cache.
 * Lookup checks determinism against the alias's primary target; storing additionally checks the
 * actual target that answered (so a fallback to a non-seed provider like Anthropic is not stored).
 */
export function evaluateCacheEligibility(opts: {
	path: string;
	task: AiTask;
	body: Record<string, unknown>;
	alias: AiGatewayAlias | null;
	targets: readonly CacheTargetDescriptor[];
}): CacheEligibilityResult {
	const { path, task, body, alias, targets } = opts;
	if (!alias?.cache?.enabled) return { eligible: false };
	if (!Number.isFinite(alias.cache.ttlSeconds) || alias.cache.ttlSeconds <= 0) return { eligible: false };
	if (targets.length === 0) return { eligible: false };
	if (!isTargetDeterministic(path, task, body, targets[0]!)) return { eligible: false };
	return { eligible: true, ttlMs: Math.round(alias.cache.ttlSeconds * 1000) };
}

function canonicalizeValue(value: unknown): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === 'number') {
		if (Object.is(value, -0)) return 0;
		return value;
	}
	if (typeof value !== 'object') return value;
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	const rec = value as Record<string, unknown>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(rec).sort()) {
		const v = rec[key];
		if (v === undefined) continue;
		sorted[key] = canonicalizeValue(v);
	}
	return sorted;
}

function normaliseMessageContent(content: unknown): unknown {
	if (typeof content === 'string') return content;
	if (Array.isArray(content) && content.length === 1) {
		const only = content[0];
		if (typeof only === 'object' && only !== null && !Array.isArray(only)) {
			const rec = only as Record<string, unknown>;
			const definedKeys = Object.keys(rec).filter((k) => rec[k] !== undefined);
			if (definedKeys.length === 2 && rec.type === 'text' && typeof rec.text === 'string') {
				return rec.text;
			}
		}
	}
	return canonicalizeValue(content);
}

function normaliseMessages(raw: unknown): unknown {
	if (!Array.isArray(raw)) return canonicalizeValue(raw);
	return raw.map((msg) => {
		if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
			return canonicalizeValue(msg);
		}
		const rec = msg as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(rec).sort()) {
			const v = rec[key];
			if (v === undefined) continue;
			out[key] = key === 'content' ? normaliseMessageContent(v) : canonicalizeValue(v);
		}
		return out;
	});
}

/** Normalise request parameters into a canonical object for exact-match hashing. */
export function normaliseRequestParams(path: string, body: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(body).sort()) {
		if (NON_SEMANTIC_KEYS.has(key)) continue;
		const value = body[key];
		if (value === undefined) continue;
		if (key === 'messages' && path === '/v1/chat/completions') {
			out[key] = normaliseMessages(value);
			continue;
		}
		if (key === 'stop') {
			if (typeof value === 'string') {
				out[key] = [value];
				continue;
			}
			if (Array.isArray(value) && value.length === 0) continue;
		}
		if (key === 'n' && value === 1) continue;
		if ((key === 'tools' || key === 'functions') && Array.isArray(value) && value.length === 0) continue;
		out[key] = canonicalizeValue(value);
	}
	return out;
}

/**
 * Compute the SHA-256 hex key for an exact-match cached response.
 * Always binds `orgId`, alias identity, ordered target routes, endpoint path and normalised params.
 */
export function buildExactMatchCacheKey(opts: {
	orgId: string;
	alias: AiGatewayAlias;
	targetRoutes: readonly string[];
	path: string;
	body: Record<string, unknown>;
}): string {
	const payload = canonicalizeValue({
		v: 1,
		orgId: opts.orgId,
		aliasId: opts.alias.id,
		aliasRoute: opts.alias.routeName,
		targets: [...opts.targetRoutes],
		path: opts.path,
		params: normaliseRequestParams(opts.path, opts.body),
	});
	return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function entryByteSize(entry: Omit<CachedResponseEntry, 'bytes'>): number {
	return (
		entry.body.byteLength +
		entry.orgId.length +
		entry.aliasId.length +
		entry.hash.length +
		entry.contentType.length +
		entry.routeName.length +
		(entry.provider?.length ?? 0) +
		128
	);
}

function compositeKey(orgId: string, hash: string): string {
	return `${orgId}\u0000${hash}`;
}

/**
 * Bounded in-memory LRU cache with strict per-org isolation and optional persistent backing store.
 */
export class GatewayResponseCache {
	private readonly entries = new Map<string, CachedResponseEntry>();
	private readonly maxBytes: number;
	private readonly maxEntryBytes: number;
	private readonly maxEntries: number;
	private readonly now: () => number;
	private lastPurgeAt = Number.NEGATIVE_INFINITY;
	private readonly backingStore?: ResponseCacheBackingStore;
	private totalBytes = 0;

	constructor(options: GatewayResponseCacheOptions = {}) {
		this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_CACHE_MAX_BYTES);
		this.maxEntryBytes = Math.min(this.maxBytes, Math.max(256, options.maxEntryBytes ?? DEFAULT_CACHE_MAX_ENTRY_BYTES));
		this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES);
		this.now = options.now ?? Date.now;
		this.backingStore = options.backingStore;
	}

	async get(orgId: string, hash: string): Promise<CachedResponseEntry | null> {
		const now = this.now();
		const key = compositeKey(orgId, hash);
		const existing = this.entries.get(key);
		if (existing) {
			if (existing.orgId !== orgId || existing.expiresAt <= now) {
				this.deleteKey(key);
			} else {
				// Promote to most-recently-used.
				this.entries.delete(key);
				this.entries.set(key, existing);
				return existing;
			}
		}

		if (!this.backingStore) return null;

		try {
			const persisted = await this.backingStore.get(orgId, hash, now);
			if (!persisted || persisted.orgId !== orgId || persisted.expiresAt <= now) return null;
			this.putInMemory(persisted, now);
			return persisted;
		} catch {
			return null;
		}
	}

	async set(input: Omit<CachedResponseEntry, 'bytes'>): Promise<boolean> {
		const now = this.now();
		if (input.expiresAt <= now) return false;
		const bytes = entryByteSize(input);
		if (bytes > this.maxEntryBytes || bytes > this.maxBytes) return false;

		const entry: CachedResponseEntry = { ...input, bytes };
		this.putInMemory(entry, now);

		if (this.backingStore) {
			try {
				await this.backingStore.set(entry);
			} catch {
				// Backing-store write errors must never fail inference.
			}
		}
		return true;
	}

	async invalidateAlias(orgId: string, aliasId: string): Promise<void> {
		// Deleting the current key while iterating a Map is safe, so no snapshot copy is needed.
		for (const [key, entry] of this.entries) {
			if (entry.orgId === orgId && entry.aliasId === aliasId) {
				this.deleteKey(key);
			}
		}
		if (this.backingStore) {
			try {
				await this.backingStore.deleteByAlias(orgId, aliasId);
			} catch {}
		}
	}

	async clear(): Promise<void> {
		this.entries.clear();
		this.totalBytes = 0;
		if (this.backingStore) {
			try {
				await this.backingStore.clear();
			} catch {}
		}
	}

	stats(): { entries: number; bytes: number; maxBytes: number } {
		return { entries: this.entries.size, bytes: this.totalBytes, maxBytes: this.maxBytes };
	}

	private putInMemory(entry: CachedResponseEntry, now: number): void {
		const key = compositeKey(entry.orgId, entry.hash);
		if (this.entries.has(key)) this.deleteKey(key);

		if (this.totalBytes + entry.bytes > this.maxBytes || this.entries.size >= this.maxEntries) {
			// Expired entries are already ignored on read, so a full sweep is only needed now and then;
			// doing it on every put at capacity made each write O(entries).
			if (now - this.lastPurgeAt >= PURGE_EXPIRED_INTERVAL_MS) {
				this.lastPurgeAt = now;
				this.purgeExpired(now);
			}
		}
		while (
			this.entries.size > 0 &&
			(this.totalBytes + entry.bytes > this.maxBytes || this.entries.size >= this.maxEntries)
		) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) break;
			this.deleteKey(oldestKey);
		}
		if (entry.bytes > this.maxBytes) return;

		this.entries.set(key, entry);
		this.totalBytes += entry.bytes;
	}

	private purgeExpired(now: number): void {
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt <= now) this.deleteKey(key);
		}
	}

	private deleteKey(key: string): void {
		const existing = this.entries.get(key);
		if (!existing) return;
		this.entries.delete(key);
		this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
	}
}

interface SqliteCacheRow {
	org_id: string;
	hash: string;
	alias_id: string;
	status: number;
	content_type: string;
	body: Uint8Array;
	route_name: string;
	provider: string | null;
	created_at: number;
	expires_at: number;
	bytes: number;
	last_accessed_at: number;
}

/**
 * Optional SQLite-backed shared/persistent response cache store (enabled via
 * `YOAL_AI_GATEWAY_CACHE_PATH`). Strictly enforces `org_id` isolation and a byte cap with LRU
 * eviction so on-disk usage stays bounded.
 */
export class SqliteResponseCacheStore implements ResponseCacheBackingStore {
	private readonly db: Database;
	private readonly maxBytes: number;

	constructor(path: string, options: { maxBytes?: number } = {}) {
		this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_CACHE_MAX_BYTES * 4);
		this.db = new Database(path, { create: true, strict: true });
		this.db.run('PRAGMA journal_mode = WAL');
		this.db.run('PRAGMA synchronous = NORMAL');
		this.db.run('PRAGMA busy_timeout = 2000');
		this.db.run(`
			CREATE TABLE IF NOT EXISTS ai_response_cache (
				org_id TEXT NOT NULL,
				hash TEXT NOT NULL,
				alias_id TEXT NOT NULL,
				status INTEGER NOT NULL,
				content_type TEXT NOT NULL,
				body BLOB NOT NULL,
				route_name TEXT NOT NULL,
				provider TEXT,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				last_accessed_at INTEGER NOT NULL,
				bytes INTEGER NOT NULL,
				PRIMARY KEY (org_id, hash)
			);
			CREATE INDEX IF NOT EXISTS ai_response_cache_lru_idx ON ai_response_cache (last_accessed_at);
			CREATE INDEX IF NOT EXISTS ai_response_cache_alias_idx ON ai_response_cache (org_id, alias_id);
			CREATE INDEX IF NOT EXISTS ai_response_cache_expires_idx ON ai_response_cache (expires_at);
			CREATE TABLE IF NOT EXISTS ai_response_cache_totals (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				total_bytes INTEGER NOT NULL
			);
			CREATE TRIGGER IF NOT EXISTS ai_response_cache_total_insert AFTER INSERT ON ai_response_cache BEGIN
				UPDATE ai_response_cache_totals SET total_bytes = total_bytes + NEW.bytes WHERE id = 1;
			END;
			CREATE TRIGGER IF NOT EXISTS ai_response_cache_total_update AFTER UPDATE OF bytes ON ai_response_cache BEGIN
				UPDATE ai_response_cache_totals SET total_bytes = total_bytes - OLD.bytes + NEW.bytes WHERE id = 1;
			END;
			CREATE TRIGGER IF NOT EXISTS ai_response_cache_total_delete AFTER DELETE ON ai_response_cache BEGIN
				UPDATE ai_response_cache_totals SET total_bytes = total_bytes - OLD.bytes WHERE id = 1;
			END;
		`);
		// Re-derive the running total once per open. The triggers keep it exact for writes made
		// through this schema; this also corrects drift if an older process wrote without them.
		this.db.run(
			`INSERT OR REPLACE INTO ai_response_cache_totals (id, total_bytes)
			 VALUES (1, (SELECT COALESCE(SUM(bytes), 0) FROM ai_response_cache))`,
		);
	}

	get(orgId: string, hash: string, now: number): CachedResponseEntry | null {
		const row = this.db
			.query<SqliteCacheRow, [string, string]>(
				`SELECT org_id, hash, alias_id, status, content_type, body, route_name, provider, created_at, expires_at, bytes, last_accessed_at
				 FROM ai_response_cache WHERE org_id = ? AND hash = ?`,
			)
			.get(orgId, hash);
		if (!row) return null;
		if (row.expires_at <= now) {
			this.db.run('DELETE FROM ai_response_cache WHERE org_id = ? AND hash = ?', [orgId, hash]);
			return null;
		}
		// LRU recency only needs minute granularity; touching on every hit made each hit a write.
		if (now - row.last_accessed_at >= LRU_TOUCH_INTERVAL_MS) {
			this.db.run('UPDATE ai_response_cache SET last_accessed_at = ? WHERE org_id = ? AND hash = ?', [now, orgId, hash]);
		}
		return {
			orgId: row.org_id,
			aliasId: row.alias_id,
			hash: row.hash,
			status: row.status,
			contentType: row.content_type,
			body: row.body instanceof Uint8Array ? new Uint8Array(row.body) : new Uint8Array(row.body),
			routeName: row.route_name,
			...(row.provider ? { provider: row.provider } : {}),
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			bytes: row.bytes,
		};
	}

	set(entry: CachedResponseEntry): void {
		if (entry.bytes > this.maxBytes) return;
		this.db.transaction(() => {
			this.db.run(
				`INSERT INTO ai_response_cache
				  (org_id, hash, alias_id, status, content_type, body, route_name, provider, created_at, expires_at, last_accessed_at, bytes)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(org_id, hash) DO UPDATE SET
				   alias_id = excluded.alias_id,
				   status = excluded.status,
				   content_type = excluded.content_type,
				   body = excluded.body,
				   route_name = excluded.route_name,
				   provider = excluded.provider,
				   created_at = excluded.created_at,
				   expires_at = excluded.expires_at,
				   last_accessed_at = excluded.last_accessed_at,
				   bytes = excluded.bytes`,
				[
					entry.orgId,
					entry.hash,
					entry.aliasId,
					entry.status,
					entry.contentType,
					entry.body,
					entry.routeName,
					entry.provider ?? null,
					entry.createdAt,
					entry.expiresAt,
					entry.createdAt,
					entry.bytes,
				],
			);

			this.db.run('DELETE FROM ai_response_cache WHERE expires_at <= ?', [entry.createdAt]);
			let total = this.readTotalBytes();
			while (total > this.maxBytes) {
				const victims = this.db
					.query<{ org_id: string; hash: string; bytes: number }, []>(
						'SELECT org_id, hash, bytes FROM ai_response_cache ORDER BY last_accessed_at ASC LIMIT 32',
					)
					.all();
				if (victims.length === 0) break;
				for (const victim of victims) {
					this.db.run('DELETE FROM ai_response_cache WHERE org_id = ? AND hash = ?', [victim.org_id, victim.hash]);
					total -= victim.bytes;
					if (total <= this.maxBytes) break;
				}
			}
		})();
	}

	/** Maintained by triggers, so this is one row read instead of a full-table SUM per write. */
	private readTotalBytes(): number {
		return (
			this.db
				.query<{ total_bytes: number }, []>('SELECT total_bytes FROM ai_response_cache_totals WHERE id = 1')
				.get()?.total_bytes ?? 0
		);
	}

	deleteByAlias(orgId: string, aliasId: string): void {
		this.db.run('DELETE FROM ai_response_cache WHERE org_id = ? AND alias_id = ?', [orgId, aliasId]);
	}

	clear(): void {
		this.db.run('DELETE FROM ai_response_cache');
	}

	close(): void {
		this.db.close();
	}
}
