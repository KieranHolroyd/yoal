import { describe, expect, test } from 'bun:test';
import { aiKeyLimitsSchema, type AiGatewayDesired, type AiKeyLimits } from '@yoal/contracts';
import type { AuthenticatedCaller } from './auth.ts';
import { LimitWindowSync } from './limit-sync.ts';
import { GatewayLimiter, limitWindowStart } from './limits.ts';
import { AiGatewayApp } from './server.ts';

// 2026-12-15T10:00:00Z: a minute boundary, well inside a UTC day and month.
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

function caller(limits: Partial<AiKeyLimits>, spent: Partial<Pick<AuthenticatedCaller, 'spentTokensToday' | 'spentTokensMonth' | 'spentRequestsToday'>> = {}): AuthenticatedCaller {
	return {
		kind: 'key',
		orgId: 'org_1',
		projectId: null,
		keyId: 'key_1',
		models: ['*'],
		limits: aiKeyLimitsSchema.parse(limits),
		spentTokensToday: spent.spentTokensToday ?? 0,
		spentTokensMonth: spent.spentTokensMonth ?? 0,
		spentRequestsToday: spent.spentRequestsToday ?? 0,
	};
}

function acquire(limiter: GatewayLimiter, who: AuthenticatedCaller, now: number, estimatedTokens = 0) {
	return limiter.acquire({ caller: who, estimatedTokens, sharedServerId: null, sharedPerOrgLimit: 0, now });
}

/** Acquire and release straight away (so concurrency never binds); returns how many were admitted. */
function admitted(limiter: GatewayLimiter, who: AuthenticatedCaller, now: number, attempts: number): number {
	let ok = 0;
	for (let i = 0; i < attempts; i++) {
		const decision = acquire(limiter, who, now);
		if (decision.ok) {
			ok++;
			decision.reservation.release(0);
		}
	}
	return ok;
}

describe('GatewayLimiter shared windows (D460)', () => {
	test('windows are aligned to fixed minutes, so they reset on the minute, not 60 s after the first request', () => {
		expect(limitWindowStart(T0 + 59_999)).toBe(T0);
		expect(limitWindowStart(T0 + 60_000)).toBe(T0 + 60_000);
		const limiter = new GatewayLimiter(1, {}, T0);
		const who = caller({ rpm: 2 });
		// First request 50 s into the minute; a rolling window would block until T0+110 s.
		expect(admitted(limiter, who, T0 + 50_000, 3)).toBe(2);
		expect(acquire(limiter, who, T0 + 59_000).ok).toBe(false);
		expect(admitted(limiter, who, T0 + 60_000, 1)).toBe(1);
		expect(limiter.localWindowCounts(T0 + 60_500)).toEqual({ windowStart: T0 + 60_000, buckets: { key_1: { requests: 1, tokens: 0 } } });
	});

	test('one gateway enforces the full limit with no sync', () => {
		const limiter = new GatewayLimiter(1, {}, T0);
		expect(limiter.sharedWindowsActive(T0)).toBe(false);
		expect(admitted(limiter, caller({ rpm: 10 }), T0, 20)).toBe(10);
	});

	test('a fresh sync enforces the full limit against local plus peers\' counts', () => {
		const limiter = new GatewayLimiter(2, { syncStaleAfterMs: 6_000 }, T0);
		limiter.applyPeerCounts(T0, { key_1: { requests: 7, tokens: 0 } }, T0 + 1_000);
		expect(limiter.sharedWindowsActive(T0 + 2_000)).toBe(true);
		// Full cap 10, peers already used 7: three more here.
		expect(admitted(limiter, caller({ rpm: 10 }), T0 + 2_000, 10)).toBe(3);
		const blocked = acquire(limiter, caller({ rpm: 10 }), T0 + 2_000);
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.headers['x-ratelimit-limit-requests']).toBe('10');
	});

	test('peers\' tokens count against the full TPM limit', () => {
		const limiter = new GatewayLimiter(3, {}, T0);
		limiter.applyPeerCounts(T0, { key_1: { requests: 1, tokens: 900 } }, T0);
		const who = caller({ rpm: 100, tpm: 1_000 });
		expect(acquire(limiter, who, T0 + 1_000, 200).ok).toBe(false);
		expect(acquire(limiter, who, T0 + 1_000, 50).ok).toBe(true);
	});

	test('peers\' counts from an earlier window are ignored', () => {
		const limiter = new GatewayLimiter(2, {}, T0);
		limiter.applyPeerCounts(T0, { key_1: { requests: 10, tokens: 0 } }, T0 + 59_000);
		expect(admitted(limiter, caller({ rpm: 10 }), T0 + 60_500, 20)).toBe(10);
	});

	test('a stale sync falls back to the limit divided by the gateway count', () => {
		const limiter = new GatewayLimiter(2, { syncStaleAfterMs: 6_000 }, T0);
		limiter.applyPeerCounts(T0, {}, T0);
		expect(limiter.sharedWindowsActive(T0 + 7_000)).toBe(false);
		expect(admitted(limiter, caller({ rpm: 10 }), T0 + 7_000, 20)).toBe(5);
	});

	test('never synced with several gateways also uses the divided cap', () => {
		const limiter = new GatewayLimiter(4, {}, T0);
		expect(admitted(limiter, caller({ rpm: 10 }), T0, 20)).toBe(2);
	});

	test('concurrency stays per gateway even while windows are shared', () => {
		const limiter = new GatewayLimiter(2, {}, T0);
		limiter.applyPeerCounts(T0, {}, T0);
		const who = caller({ rpm: 100, maxConcurrency: 4 });
		expect(acquire(limiter, who, T0).ok).toBe(true);
		expect(acquire(limiter, who, T0).ok).toBe(true);
		const third = acquire(limiter, who, T0);
		expect(third.ok).toBe(false);
		if (!third.ok) expect(third.message).toContain('Concurrency limit exceeded (2');
	});

	test('the sync posts local counts and applies the answer; one gateway skips it', async () => {
		const limiter = new GatewayLimiter(2, {}, T0);
		admitted(limiter, caller({ rpm: 100 }), T0 + 500, 3);
		let posted: unknown = null;
		let gatewayCount = 2;
		const sync = new LimitWindowSync({
			limiter,
			target: () => ({ controlOrigin: 'https://control.test', gatewayCount }),
			nodeToken: 'node-token',
			now: () => T0 + 1_000,
			fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
				expect(String(url)).toBe('https://control.test/api/agent/ai/limit-windows');
				expect((init?.headers as Record<string, string>).authorization).toBe('Bearer node-token');
				posted = JSON.parse(String(init?.body));
				return Response.json({ windowStart: T0, peers: { key_1: { requests: 96, tokens: 0 } } });
			}) as typeof fetch,
		});
		expect(await sync.sync()).toBe(true);
		expect(posted).toEqual({ windowStart: T0, buckets: { key_1: { requests: 3, tokens: 0 } } });
		expect(admitted(limiter, caller({ rpm: 100 }), T0 + 1_500, 5)).toBe(1);

		gatewayCount = 1;
		posted = null;
		expect(await sync.sync()).toBe(false);
		expect(posted).toBeNull();
	});

	test('a failed sync throws and leaves the last success to go stale', async () => {
		const limiter = new GatewayLimiter(2, { syncStaleAfterMs: 6_000 }, T0);
		limiter.applyPeerCounts(T0, {}, T0);
		const sync = new LimitWindowSync({
			limiter,
			target: () => ({ controlOrigin: 'https://control.test', gatewayCount: 2 }),
			nodeToken: 'node-token',
			now: () => T0 + 3_000,
			fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
		});
		await expect(sync.sync()).rejects.toThrow('503');
		expect(limiter.sharedWindowsActive(T0 + 3_000)).toBe(true);
		expect(limiter.sharedWindowsActive(T0 + 6_001)).toBe(false);
	});
});

describe('GatewayLimiter budgets', () => {
	const key = (spent: number, requests = 0) => ({ id: 'key_1', spentTokensToday: spent, spentTokensMonth: spent, spentRequestsToday: requests });

	test('local usage is not counted twice once reconciled spend includes it', () => {
		const limiter = new GatewayLimiter(1, {}, T0);
		limiter.reconcileSpend([key(0)], T0);
		const budget = { rpm: 1_000, dailyTokenBudget: 1_000, monthlyTokenBudget: 5_000 };

		const first = acquire(limiter, caller(budget), T0);
		expect(first.ok).toBe(true);
		if (first.ok) first.reservation.release(600);
		expect(limiter.localBudgetUsage('key_1', T0)).toEqual({ dayTokens: 600, monthTokens: 600, dayRequests: 1 });

		// The usage flush lands: still counted locally (as flushed) until spend is reconciled.
		limiter.commitFlush(limiter.markFlush());
		expect(limiter.localBudgetUsage('key_1', T0)).toEqual({ dayTokens: 600, monthTokens: 600, dayRequests: 1 });

		// A reload without new spend keeps it…
		limiter.reconcileSpend([key(0)], T0 + 1_000);
		expect(limiter.localBudgetUsage('key_1', T0).dayTokens).toBe(600);

		// …and one with reconciled spend drops it: 600 reconciled + 0 local, not 1 200.
		limiter.reconcileSpend([key(600, 1)], T0 + 2_000);
		expect(limiter.localBudgetUsage('key_1', T0)).toEqual({ dayTokens: 0, monthTokens: 0, dayRequests: 0 });
		expect(acquire(limiter, caller(budget, { spentTokensToday: 600, spentTokensMonth: 600, spentRequestsToday: 1 }), T0 + 3_000).ok).toBe(true);
	});

	test('usage after the flush mark stays pending, and the monthly budget counts it too', () => {
		const limiter = new GatewayLimiter(1, {}, T0);
		limiter.reconcileSpend([key(0)], T0);
		const budget = { rpm: 1_000, monthlyTokenBudget: 1_000 };
		const a = acquire(limiter, caller(budget), T0);
		if (a.ok) a.reservation.release(400);
		const mark = limiter.markFlush();
		const b = acquire(limiter, caller(budget), T0);
		if (b.ok) b.reservation.release(700);
		limiter.commitFlush(mark);
		limiter.reconcileSpend([{ ...key(400, 1) }], T0 + 1_000);
		// 400 reconciled + 700 pending = 1 100 >= 1 000.
		const blocked = acquire(limiter, caller(budget, { spentTokensToday: 400, spentTokensMonth: 400, spentRequestsToday: 1 }), T0 + 2_000);
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.message).toContain('Monthly');
	});

	test('a failed usage flush keeps the usage counted locally', () => {
		const limiter = new GatewayLimiter(1, {}, T0);
		limiter.reconcileSpend([key(0)], T0);
		const a = acquire(limiter, caller({ rpm: 1_000 }), T0);
		if (a.ok) a.reservation.release(300);
		limiter.markFlush(); // never committed
		limiter.reconcileSpend([key(50)], T0 + 1_000);
		expect(limiter.localBudgetUsage('key_1', T0).dayTokens).toBe(300);
	});

	test('reconciled spend loaded on an earlier UTC day does not count against today', () => {
		const limiter = new GatewayLimiter(1, {}, T0);
		limiter.reconcileSpend([key(1_000)], T0);
		const yesterdaySpend = caller({ dailyTokenBudget: 1_000 }, { spentTokensToday: 1_000, spentTokensMonth: 1_000 });
		expect(acquire(limiter, yesterdaySpend, T0).ok).toBe(false);
		expect(acquire(limiter, yesterdaySpend, T0 + 86_400_000).ok).toBe(true);
	});
});

describe('AiGatewayApp reload (D460)', () => {
	const state = (gatewayCount: number, digestChar: string, spent = 0): AiGatewayDesired => ({
		host: 'ai.sites.test',
		gatewayCount,
		jwks: [],
		routes: [],
		directRoutes: [],
		providers: [],
		aliases: [],
		keys: [
			{
				id: 'key_1',
				orgId: 'org_1',
				projectId: null,
				hash: 'a'.repeat(64),
				hashScheme: 'sha256',
				models: ['*'],
				allowedCidrs: [],
				expiresAt: null,
				limits: aiKeyLimitsSchema.parse({ rpm: 10 }),
				spentTokensToday: spent,
				spentTokensMonth: spent,
				spentRequestsToday: 0,
			},
		],
		digest: digestChar.repeat(64),
	});

	test('a reload updates the gateway count in place and keeps the windows', () => {
		const app = new AiGatewayApp(state(1, 'a'));
		const limiter = app.limiter;
		expect(limiter.liveGateways).toBe(1);
		const now = Date.now();
		expect(admitted(limiter, caller({ rpm: 10 }), now, 3)).toBe(3);

		app.reload(state(2, 'b'));
		expect(app.limiter).toBe(limiter);
		expect(limiter.liveGateways).toBe(2);
		// Divided cap 5 (never synced), 3 already used in this window.
		expect(admitted(limiter, caller({ rpm: 10 }), now, 10)).toBe(2);
	});

	test('a successful usage flush then a reload with fresh spend clears the flushed tokens', async () => {
		const app = new AiGatewayApp(state(1, 'a'), { onFlushUsage: async () => undefined });
		const now = Date.now();
		const a = acquire(app.limiter, caller({ rpm: 100 }), now);
		if (a.ok) a.reservation.release(250);
		app.usage.record({
			orgId: 'org_1',
			projectId: null,
			keyId: 'key_1',
			serverId: null,
			route: 'r',
			task: 'chat',
			inputTokens: 100,
			outputTokens: 150,
		});
		await app.flushUsage();
		expect(app.limiter.localBudgetUsage('key_1', now).dayTokens).toBe(250);
		app.reload(state(1, 'c', 250));
		expect(app.limiter.localBudgetUsage('key_1', now).dayTokens).toBe(0);
	});

	test('a failed usage POST is retried by the next flush, merged with new usage', async () => {
		const bodies: { records: { requests: number; inputTokens: number }[] }[] = [];
		let calls = 0;
		const fetchFn = (async (_url: unknown, init?: { body?: unknown }) => {
			calls++;
			bodies.push(JSON.parse(String(init?.body)));
			return new Response('down', { status: calls === 1 ? 503 : 200 });
		}) as unknown as typeof fetch;
		const app = new AiGatewayApp(
			{ ...state(1, 'a'), controlOrigin: 'https://control.test' },
			{ fetchFn, nodeToken: 'node-token' },
		);
		app.usage.record({ orgId: 'org_1', projectId: null, keyId: 'key_1', serverId: null, route: 'r', task: 'chat', inputTokens: 10, now: T0 });
		await expect(app.flushUsage()).rejects.toThrow('Usage flush failed (503)');
		app.usage.record({ orgId: 'org_1', projectId: null, keyId: 'key_1', serverId: null, route: 'r', task: 'chat', inputTokens: 1, now: T0 });
		expect(await app.flushUsage()).toBe(1);
		const retried = bodies[1]?.records ?? [];
		expect(retried).toHaveLength(1);
		expect(retried[0]?.requests).toBe(2);
		expect(retried[0]?.inputTokens).toBe(11);
	});

	test('a usage backlog is posted in chunks the control plane accepts, and only the unsent part is kept', async () => {
		const sizes: number[] = [];
		let calls = 0;
		const fetchFn = (async (_url: unknown, init?: { body?: unknown }) => {
			calls++;
			sizes.push((JSON.parse(String(init?.body)) as { records: unknown[] }).records.length);
			return new Response('ok', { status: calls === 1 ? 200 : 503 });
		}) as unknown as typeof fetch;
		const app = new AiGatewayApp(
			{ ...state(1, 'a'), controlOrigin: 'https://control.test' },
			{ fetchFn, nodeToken: 'node-token' },
		);
		for (let i = 0; i < 2_001; i++) {
			app.usage.record({ orgId: 'org_1', projectId: null, keyId: 'key_1', serverId: null, route: `r${i}`, task: 'chat', now: T0 });
		}
		await expect(app.flushUsage()).rejects.toThrow('Usage flush failed (503)');
		expect(sizes).toEqual([2_000, 1]);
		sizes.length = 0;
		calls = 0;
		expect(await app.flushUsage()).toBe(1);
		expect(sizes).toEqual([1]);
	});
});
