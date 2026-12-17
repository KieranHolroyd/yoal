import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AiGatewayAlias } from '@yoal/contracts';
import {
	buildExactMatchCacheKey,
	evaluateCacheEligibility,
	GatewayResponseCache,
	hasToolsWithSideEffects,
	responseHasToolCalls,
	SqliteResponseCacheStore,
	targetHonoursSeed,
	type CacheTargetDescriptor,
} from './cache.ts';

function makeAlias(overrides: Partial<AiGatewayAlias> = {}): AiGatewayAlias {
	return {
		id: 'aia_1',
		orgId: 'org_1',
		name: 'chat',
		routeName: 'org_1/chat',
		targets: [{ route: 'org_1/chat-4b', weight: 1 }],
		fallbackOn: ['unavailable', 'overloaded', 'timeout', 'rate_limited'],
		timeoutMs: null,
		cache: { enabled: true, ttlSeconds: 60 },
		...overrides,
	};
}

const localOpenAi: CacheTargetDescriptor = { kind: 'local', protocol: 'openai', routeName: 'org_1/chat-4b' };
const providerOpenAi: CacheTargetDescriptor = {
	kind: 'provider',
	providerKind: 'openai-compatible',
	routeName: 'org_1/openai/gpt-4o-mini',
};
const providerAnthropic: CacheTargetDescriptor = {
	kind: 'provider',
	providerKind: 'anthropic',
	routeName: 'org_1/anthropic/claude-3-5-sonnet',
};
const localTei: CacheTargetDescriptor = { kind: 'local', protocol: 'tei', routeName: 'org_1/embed-small' };

describe('AI exact-match cache eligibility & key normalisation (D506)', () => {
	test('off by default; requires temperature 0 or seed where honoured, non-streaming, and no tools', () => {
		const disabledAlias = makeAlias({ cache: { enabled: false, ttlSeconds: 60 } });
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0, messages: [{ role: 'user', content: 'hi' }] },
				alias: disabledAlias,
				targets: [localOpenAi],
			}).eligible,
		).toBe(false);

		const enabledAlias = makeAlias();
		// temperature: 0 is eligible everywhere (including Anthropic)
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0, messages: [{ role: 'user', content: 'hi' }] },
				alias: enabledAlias,
				targets: [providerAnthropic],
			}),
		).toEqual({ eligible: true, ttlMs: 60_000 });

		// non-zero temperature without seed -> ineligible
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0.7, messages: [{ role: 'user', content: 'hi' }] },
				alias: enabledAlias,
				targets: [localOpenAi],
			}).eligible,
		).toBe(false);

		// seed on OpenAI-compatible & local openai -> eligible; seed on Anthropic -> ineligible
		expect(targetHonoursSeed(localOpenAi)).toBe(true);
		expect(targetHonoursSeed(providerOpenAi)).toBe(true);
		expect(targetHonoursSeed(providerAnthropic)).toBe(false);
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0.5, seed: 42, messages: [{ role: 'user', content: 'hi' }] },
				alias: enabledAlias,
				targets: [providerOpenAi],
			}).eligible,
		).toBe(true);
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0.5, seed: 42, messages: [{ role: 'user', content: 'hi' }] },
				alias: enabledAlias,
				targets: [providerAnthropic],
			}).eligible,
		).toBe(false);

		// streaming -> ineligible
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: { temperature: 0, stream: true, messages: [{ role: 'user', content: 'hi' }] },
				alias: enabledAlias,
				targets: [localOpenAi],
			}).eligible,
		).toBe(false);

		// tools / functions -> ineligible
		expect(
			hasToolsWithSideEffects({
				temperature: 0,
				tools: [{ type: 'function', function: { name: 'delete_user' } }],
			}),
		).toBe(true);
		expect(
			evaluateCacheEligibility({
				path: '/v1/chat/completions',
				task: 'chat',
				body: {
					temperature: 0,
					tools: [{ type: 'function', function: { name: 'delete_user' } }],
					messages: [{ role: 'user', content: 'hi' }],
				},
				alias: enabledAlias,
				targets: [localOpenAi],
			}).eligible,
		).toBe(false);

		// embeddings & rerank are inherently deterministic
		expect(
			evaluateCacheEligibility({
				path: '/v1/embeddings',
				task: 'embed',
				body: { input: 'hello world' },
				alias: enabledAlias,
				targets: [localTei],
			}).eligible,
		).toBe(true);
		expect(
			evaluateCacheEligibility({
				path: '/v1/rerank',
				task: 'rerank',
				body: { query: 'q', documents: ['a', 'b'] },
				alias: enabledAlias,
				targets: [localTei],
			}).eligible,
		).toBe(true);

		// response tool_calls guard
		const toolCallBody = new TextEncoder().encode(
			JSON.stringify({
				choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{ id: 'c1' }] } }],
			}),
		);
		expect(responseHasToolCalls(toolCallBody, 'application/json')).toBe(true);
		const plainBody = new TextEncoder().encode(
			JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }),
		);
		expect(responseHasToolCalls(plainBody, 'application/json')).toBe(false);
	});

	test('normalises equivalent requests to the same hash and isolates across orgs, targets and params', () => {
		const aliasA = makeAlias({ id: 'aia_1', orgId: 'org_1', routeName: 'org_1/chat' });
		const aliasB = makeAlias({ id: 'aia_2', orgId: 'org_2', routeName: 'org_2/chat' });

		const k1 = buildExactMatchCacheKey({
			orgId: 'org_1',
			alias: aliasA,
			targetRoutes: ['yoal/shared-chat'],
			path: '/v1/chat/completions',
			body: {
				model: 'chat',
				temperature: 0,
				stop: 'END',
				n: 1,
				messages: [{ role: 'user', content: 'Hello world' }],
			},
		});
		const k2 = buildExactMatchCacheKey({
			orgId: 'org_1',
			alias: aliasA,
			targetRoutes: ['yoal/shared-chat'],
			path: '/v1/chat/completions',
			body: {
				messages: [{ content: [{ text: 'Hello world', type: 'text' }], role: 'user' }],
				user: 'user-42',
				stream: false,
				stop: ['END'],
				temperature: -0,
				model: 'org_1/chat',
			},
		});
		expect(k1).toBe(k2);

		// Different org with same alias name and shared model -> MUST differ
		const kOtherOrg = buildExactMatchCacheKey({
			orgId: 'org_2',
			alias: aliasB,
			targetRoutes: ['yoal/shared-chat'],
			path: '/v1/chat/completions',
			body: {
				model: 'chat',
				temperature: 0,
				stop: 'END',
				messages: [{ role: 'user', content: 'Hello world' }],
			},
		});
		expect(kOtherOrg).not.toBe(k1);

		// Different target list -> MUST differ
		const kDiffTarget = buildExactMatchCacheKey({
			orgId: 'org_1',
			alias: aliasA,
			targetRoutes: ['org_1/chat-8b'],
			path: '/v1/chat/completions',
			body: {
				model: 'chat',
				temperature: 0,
				stop: 'END',
				messages: [{ role: 'user', content: 'Hello world' }],
			},
		});
		expect(kDiffTarget).not.toBe(k1);

		// Different sampling param (e.g. max_tokens or top_k) -> MUST differ
		const kDiffParam = buildExactMatchCacheKey({
			orgId: 'org_1',
			alias: aliasA,
			targetRoutes: ['yoal/shared-chat'],
			path: '/v1/chat/completions',
			body: {
				model: 'chat',
				temperature: 0,
				stop: 'END',
				max_tokens: 16,
				messages: [{ role: 'user', content: 'Hello world' }],
			},
		});
		expect(kDiffParam).not.toBe(k1);
	});
});

describe('GatewayResponseCache bounded LRU & optional SQLite backing store', () => {
	test('enforces byte cap with LRU eviction, TTL expiry, oversized entry skip, and org isolation', async () => {
		let now = 1_000_000;
		// Small byte cap: fits 2 entries (~400 B each) but not 3
		const cache = new GatewayResponseCache({
			maxBytes: 1024,
			maxEntryBytes: 600,
			now: () => now,
		});
		const mkBody = (ch: string) => new TextEncoder().encode(ch.repeat(220));

		expect(
			await cache.set({
				orgId: 'org_1',
				aliasId: 'aia_1',
				hash: 'h1',
				status: 200,
				contentType: 'application/json',
				body: mkBody('a'),
				routeName: 'org_1/chat-4b',
				createdAt: now,
				expiresAt: now + 10_000,
			}),
		).toBe(true);
		expect(
			await cache.set({
				orgId: 'org_1',
				aliasId: 'aia_1',
				hash: 'h2',
				status: 200,
				contentType: 'application/json',
				body: mkBody('b'),
				routeName: 'org_1/chat-4b',
				createdAt: now,
				expiresAt: now + 10_000,
			}),
		).toBe(true);

		// Cross-org read with same hash must return null
		expect(await cache.get('org_2', 'h1')).toBeNull();

		// Touch h1 so h2 becomes LRU
		expect(await cache.get('org_1', 'h1')).not.toBeNull();

		// Insert h3 -> evicts h2, keeps h1
		expect(
			await cache.set({
				orgId: 'org_1',
				aliasId: 'aia_1',
				hash: 'h3',
				status: 200,
				contentType: 'application/json',
				body: mkBody('c'),
				routeName: 'org_1/chat-4b',
				createdAt: now,
				expiresAt: now + 10_000,
			}),
		).toBe(true);
		expect(await cache.get('org_1', 'h2')).toBeNull();
		expect(await cache.get('org_1', 'h1')).not.toBeNull();
		expect(await cache.get('org_1', 'h3')).not.toBeNull();
		expect(cache.stats().bytes).toBeLessThanOrEqual(1024);

		// Oversized entry is skipped without evicting existing entries
		expect(
			await cache.set({
				orgId: 'org_1',
				aliasId: 'aia_1',
				hash: 'h_huge',
				status: 200,
				contentType: 'application/json',
				body: new Uint8Array(700),
				routeName: 'org_1/chat-4b',
				createdAt: now,
				expiresAt: now + 10_000,
			}),
		).toBe(false);
		expect(await cache.get('org_1', 'h1')).not.toBeNull();

		// Advance clock past TTL -> expired entries return null
		now += 15_000;
		expect(await cache.get('org_1', 'h1')).toBeNull();
		expect(await cache.get('org_1', 'h3')).toBeNull();
		expect(cache.stats().entries).toBe(0);
	});

	test('persists entries across restarts via SqliteResponseCacheStore and invalidates per alias', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-ai-cache-'));
		const dbPath = join(dir, 'cache.sqlite');
		let now = 2_000_000;
		try {
			const store1 = new SqliteResponseCacheStore(dbPath, { maxBytes: 4096 });
			const cache1 = new GatewayResponseCache({ now: () => now, backingStore: store1 });
			await cache1.set({
				orgId: 'org_1',
				aliasId: 'aia_1',
				hash: 'persist_hash',
				status: 200,
				contentType: 'application/json',
				body: new TextEncoder().encode('{"ok":true}'),
				routeName: 'org_1/chat-4b',
				createdAt: now,
				expiresAt: now + 60_000,
			});
			store1.close();

			// New cache instance backed by same SQLite file reads entry back (same org only)
			const store2 = new SqliteResponseCacheStore(dbPath, { maxBytes: 4096 });
			const cache2 = new GatewayResponseCache({ now: () => now, backingStore: store2 });
			expect(await cache2.get('org_2', 'persist_hash')).toBeNull();
			const hit = await cache2.get('org_1', 'persist_hash');
			expect(hit).not.toBeNull();
			expect(new TextDecoder().decode(hit!.body)).toBe('{"ok":true}');

			// Alias invalidation clears both memory and SQLite
			await cache2.invalidateAlias('org_1', 'aia_1');
			expect(await cache2.get('org_1', 'persist_hash')).toBeNull();
			store2.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('SQLite store keeps the running byte total exact across writes, evictions and reopen', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-ai-cache-total-'));
		const dbPath = join(dir, 'cache.sqlite');
		const now = 3_000_000;
		const mk = (hash: string, size: number) => ({
			orgId: 'org_1',
			aliasId: 'aia_1',
			hash,
			status: 200,
			contentType: 'application/json',
			body: new Uint8Array(size).fill(1),
			routeName: 'org_1/chat-4b',
			createdAt: now,
			expiresAt: now + 60_000,
			bytes: size + 200,
		});
		const readTotals = () => {
			const raw = new Database(dbPath, { readonly: true });
			try {
				const sum = raw.query<{ t: number }, []>('SELECT COALESCE(SUM(bytes), 0) AS t FROM ai_response_cache').get()!.t;
				const tracked = raw
					.query<{ t: number }, []>('SELECT total_bytes AS t FROM ai_response_cache_totals WHERE id = 1')
					.get()!.t;
				return { sum, tracked };
			} finally {
				raw.close();
			}
		};
		try {
			const store = new SqliteResponseCacheStore(dbPath, { maxBytes: 4096 });
			for (let i = 0; i < 12; i++) store.set(mk(`h${i}`, 500));
			const after = readTotals();
			expect(after.tracked).toBe(after.sum);
			expect(after.sum).toBeLessThanOrEqual(4096);
			store.deleteByAlias('org_1', 'aia_1');
			expect(readTotals()).toEqual({ sum: 0, tracked: 0 });
			store.set(mk('again', 100));
			store.close();

			// Reopen re-derives the total from the table, so it stays exact.
			const reopened = new SqliteResponseCacheStore(dbPath, { maxBytes: 4096 });
			expect(readTotals().tracked).toBe(readTotals().sum);
			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
