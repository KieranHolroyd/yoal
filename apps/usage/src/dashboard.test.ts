import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createUsageAuth, type UsageAuth } from './auth.ts';
import { loadUsageConfig } from './config.ts';
import { handleDashboardRequest, type DashboardContext } from './dashboard-api.ts';
import { RateLimiter } from './http.ts';
import { UsageStore } from './store.ts';

const ORIGIN = 'https://ae.test';
const TOKEN = 'setup-token-for-tests-0123456789';
const NOW = Date.parse('2026-11-14T12:00:00.000Z');

const dir = mkdtempSync(join(tmpdir(), 'yoal-usage-dashboard-'));
let db: Database;
let store: UsageStore;
let usageAuth: UsageAuth;
let setupToken: string | null = TOKEN;
let ctx: DashboardContext;

async function call(path: string, init: RequestInit & { cookie?: string } = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	if (init.cookie) headers.set('cookie', init.cookie);
	if (init.method && init.method !== 'GET' && !headers.has('origin')) headers.set('origin', ORIGIN);
	if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
	const request = new Request(`${ORIGIN}${path}`, { ...init, headers });
	return (await handleDashboardRequest(request, ctx)) ?? new Response(null, { status: 404 });
}

/** Sign in and return the session cookie header. */
async function signIn(email: string, password: string): Promise<string> {
	const response = await call('/api/auth/sign-in/email', { method: 'POST', body: JSON.stringify({ email, password }) });
	expect(response.status).toBe(200);
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(';')[0])
		.join('; ');
}

beforeAll(async () => {
	db = new Database(':memory:');
	store = new UsageStore(db, 400);
	const config = loadUsageConfig({ YOAL_USAGE_DATA_DIR: dir, YOAL_USAGE_PUBLIC_URL: ORIGIN, YOAL_USAGE_AUTH_SECRET: 'x'.repeat(40) });
	usageAuth = await createUsageAuth(db, config);
	ctx = {
		store,
		usageAuth,
		publicUrl: ORIGIN,
		setupToken: () => setupToken,
		onSetupComplete: () => {
			setupToken = null;
		},
		trustProxy: false,
		limiter: new RateLimiter(1_000, 60_000),
		now: () => NOW
	};
});

afterAll(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

const admin = { name: 'Admin', email: 'admin@example.test', password: 'a long admin password' };

describe('setup', () => {
	test('creates the first admin once, then closes', async () => {
		const created = await call('/api/v1/setup', { method: 'POST', body: JSON.stringify({ ...admin, token: TOKEN }) });
		expect(created.status).toBe(201);
		expect(setupToken).toBeNull();
		const again = await call('/api/v1/setup', { method: 'POST', body: JSON.stringify({ ...admin, email: 'second@example.test', token: TOKEN }) });
		expect(again.status).toBe(409);
		expect(usageAuth.userCount()).toBe(1);
	});
});

describe('second factor gate', () => {
	let cookie = '';

	test('a password-only session sees no data and cannot manage accounts', async () => {
		cookie = await signIn(admin.email, admin.password);
		const session = (await (await call('/api/v1/session', { cookie })).json()) as { user: { role: string }; secondFactor: boolean };
		expect(session.user.role).toBe('admin');
		expect(session.secondFactor).toBe(false);
		const overview = await call('/api/v1/overview', { cookie });
		expect(overview.status).toBe(403);
		expect(await overview.json()).toEqual({ error: 'second_factor_required' });
		expect((await call('/api/auth/admin/list-users', { cookie })).status).toBe(403);
	});
});
