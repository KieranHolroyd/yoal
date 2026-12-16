import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES, type AiUsageRecord } from '@yoal/contracts';
import { createDb, nodes } from '@yoal/db';
import { buildPrincipal } from '../orgs.ts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { AI_LIMIT_WINDOW_KEEP_MS, aiBudgetPeriods } from './limits.ts';

// 2026-12-15T10:00:00Z
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

let clock = T0;
const dir = mkdtempSync(join(tmpdir(), 'yoal-ai-limits-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.20.0',
	config: {
		now: () => clock,
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(9),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.20.0',
		features: { ...DEFAULT_FEATURES },
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('shared limit windows (D460)', () => {
	beforeEach(() => {
		opened.sqlite.run('DELETE FROM ai_limit_windows');
		clock = T0 + 5_000;
	});

	test('upserts each gateway\'s counts and returns the sum of the other gateways', () => {
		const gw = core.ai.gateway;
		expect(gw.syncLimitWindows('nod_a', { windowStart: T0, buckets: { key_1: { requests: 3, tokens: 300 } } })).toEqual({
			windowStart: T0,
			peers: {},
		});
		expect(
			gw.syncLimitWindows('nod_b', { windowStart: T0, buckets: { key_1: { requests: 2, tokens: 50 }, key_2: { requests: 1, tokens: 0 } } }),
		).toEqual({ windowStart: T0, peers: { key_1: { requests: 3, tokens: 300 } } });
		gw.syncLimitWindows('nod_c', { windowStart: T0, buckets: { key_1: { requests: 1, tokens: 10 } } });

		// A repeat replaces the gateway's row (counts are absolute), it does not add to it.
		expect(gw.syncLimitWindows('nod_a', { windowStart: T0, buckets: { key_1: { requests: 4, tokens: 320 } } })).toEqual({
			windowStart: T0,
			peers: { key_1: { requests: 3, tokens: 60 }, key_2: { requests: 1, tokens: 0 } },
		});
		const row = opened.sqlite
			.query<{ requests: number; tokens: number }, []>("SELECT requests, tokens FROM ai_limit_windows WHERE gateway_id = 'nod_a'")
			.get();
		expect(row).toEqual({ requests: 4, tokens: 320 });

		// Another window is separate; a window start that is not on the minute is floored.
		expect(gw.syncLimitWindows('nod_a', { windowStart: T0 + 60_500, buckets: {} })).toEqual({ windowStart: T0 + 60_000, peers: {} });
	});

	test('prunes windows older than the keep period', () => {
		const gw = core.ai.gateway;
		gw.syncLimitWindows('nod_a', { windowStart: T0, buckets: { key_1: { requests: 1, tokens: 0 } } });
		clock = T0 + AI_LIMIT_WINDOW_KEEP_MS + 61_000;
		gw.syncLimitWindows('nod_b', { windowStart: clock, buckets: { key_1: { requests: 1, tokens: 0 } } });
		const starts = opened.sqlite.query<{ window_start: number }, []>('SELECT window_start FROM ai_limit_windows').all();
		expect(starts.map((r) => r.window_start)).toEqual([Math.floor(clock / 60_000) * 60_000]);
	});

	test('counts live ingress gateways', () => {
		expect(core.ai.gateway.liveGatewayCount()).toBe(1);
		for (const id of ['nod_e1', 'nod_e2']) {
			opened.db
				.insert(nodes)
				.values({ id, name: id, mode: 'edge', status: 'online', tokenHash: `h_${id}`, createdAt: T0, updatedAt: T0 })
				.run();
		}
		opened.db
			.insert(nodes)
			.values({ id: 'nod_w', name: 'w', mode: 'worker', status: 'online', tokenHash: 'h_w', createdAt: T0, updatedAt: T0 })
			.run();
		expect(core.ai.gateway.liveGatewayCount()).toBe(2);
	});
});

describe('budget notices (D461)', () => {
	const usage = (keyId: string, tokens: number, requests = 1, hour = Math.floor(clock / 3_600_000) * 3_600_000): AiUsageRecord => ({
		hour,
		orgId: 'org_1',
		projectId: null,
		keyId,
		serverId: null,
		route: 'org_1/chat',
		task: 'chat',
		requests,
		errors: 0,
		inputTokens: tokens,
		outputTokens: 0,
		cachedTokens: 0,
		cacheHits: 0,
		images: 0,
		pages: 0,
		audioSeconds: 0,
		latencyMsSum: 0,
		ttftMsSum: 0,
	});
	const notices = (keyId: string) =>
		opened.sqlite
			.query<{ topic: string; severity: string; title: string; href: string; audience_type: string; audience_id: string; audience_permission: string }, [string]>(
				'SELECT topic, severity, title, href, audience_type, audience_id, audience_permission FROM notifications WHERE subject_id = ? ORDER BY created_at, rowid',
			)
			.all(keyId);

	test('one notice at 80% and one at 100% per budget and day', () => {
		clock = T0;
		const { accessKey } = core.ai.gateway.createKey(admin, {
			name: 'checkout',
			models: ['*'],
			limits: { dailyTokenBudget: 1_000, dailyRequestBudget: 100 },
		});
		const id = accessKey.id;

		core.ai.gateway.ingestUsage({ records: [usage(id, 500)] });
		expect(notices(id)).toHaveLength(0);

		core.ai.gateway.ingestUsage({ records: [usage(id, 300)] });
		expect(notices(id)).toEqual([
			{
				topic: 'ai.budget',
				severity: 'warning',
				title: 'AI key “checkout” used 80% of its daily token budget',
				href: `/ai/usage?key=${id}`,
				audience_type: 'org',
				audience_id: 'org_1',
				audience_permission: 'ai:read',
			},
		]);

		// Still above 80%: no repeat.
		core.ai.gateway.ingestUsage({ records: [usage(id, 50)] });
		expect(notices(id)).toHaveLength(1);

		core.ai.gateway.ingestUsage({ records: [usage(id, 200)] });
		const after = notices(id);
		expect(after).toHaveLength(2);
		expect(after[1]!.severity).toBe('critical');
		expect(after[1]!.title).toBe('AI key “checkout” ran out of its daily token budget');
		core.ai.gateway.ingestUsage({ records: [usage(id, 10)] });
		expect(notices(id)).toHaveLength(2);

		// The next UTC day starts over.
		clock = T0 + 86_400_000;
		core.ai.gateway.ingestUsage({ records: [usage(id, 900)] });
		expect(notices(id)).toHaveLength(3);
		expect(notices(id)[2]!.title).toContain('80%');
	});

	test('jumping past 100% sends only the "ran out" notice; request and monthly budgets count too', () => {
		clock = T0 + 2 * 86_400_000;
		const { accessKey } = core.ai.gateway.createKey(admin, {
			name: 'batch',
			models: ['*'],
			limits: { monthlyTokenBudget: 10_000, dailyRequestBudget: 10 },
		});
		const id = accessKey.id;
		core.ai.gateway.ingestUsage({ records: [usage(id, 12_000, 8)] });
		const sent = notices(id).map((n) => n.title);
		expect(sent).toEqual([
			'AI key “batch” ran out of its monthly token budget',
			'AI key “batch” used 80% of its daily request budget',
		]);
		const rows = opened.sqlite
			.query<{ budget: string; threshold: number; period_start: number }, [string]>(
				'SELECT budget, threshold, period_start FROM ai_budget_alerts WHERE key_id = ? ORDER BY budget, threshold',
			)
			.all(id);
		const { dayStart, monthStart } = aiBudgetPeriods(clock);
		expect(rows).toEqual([
			{ budget: 'daily_requests', threshold: 80, period_start: dayStart },
			{ budget: 'monthly_tokens', threshold: 80, period_start: monthStart },
			{ budget: 'monthly_tokens', threshold: 100, period_start: monthStart },
		]);
	});

	test('keys without budgets and the usage page series', () => {
		clock = T0 + 3 * 86_400_000;
		const { accessKey } = core.ai.gateway.createKey(admin, { name: 'free', models: ['*'], limits: {} });
		core.ai.gateway.ingestUsage({ records: [usage(accessKey.id, 1_000_000)] });
		expect(notices(accessKey.id)).toHaveLength(0);

		core.ai.gateway.ingestUsage({ records: [usage(accessKey.id, 500, 2, Math.floor(clock / 3_600_000) * 3_600_000 - 86_400_000)] });
		const series = core.ai.gateway.keyBudgetUsage(admin, { days: 30 });
		expect(series.days).toHaveLength(30);
		expect(series.days[29]).toBe(aiBudgetPeriods(clock).dayStart);
		const entry = series.keys.find((k) => k.keyId === accessKey.id)!;
		expect(entry.dayTokens).toBe(1_000_000);
		expect(entry.dayRequests).toBe(1);
		expect(entry.monthTokens).toBe(1_000_500);
		expect(entry.dailyTokens[29]).toBe(1_000_000);
		expect(entry.dailyTokens[28]).toBe(500);
		expect(entry.dailyRequests[28]).toBe(2);
	});
});
