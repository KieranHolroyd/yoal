import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-log-drains-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-07T10:00:00Z');

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '1.2.3',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});
const sql = opened.sqlite;

const platformOwner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const admin = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'admin' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_4', orgId: 'org_1', role: 'viewer' });

interface Call {
	url: string;
	headers: Record<string, string>;
	body: string;
}
let calls: Call[] = [];
let answer: () => Response = () => new Response('', { status: 202 });

core.logDrains.fetch = async (input, init) => {
	calls.push({ url: String(input), headers: { ...(init.headers as Record<string, string>) }, body: String(init.body) });
	return answer();
};
let resolved: Record<string, string[]> = {};
core.logDrains.resolveHost = async (host) => resolved[host] ?? ['203.0.113.10'];

function appLog(orgId: string, projectId: string, message: string, options: { level?: string; source?: string } = {}) {
	sql.run(
		`INSERT INTO log_events (org_id, project_id, deployment_id, node_id, source, stream, level, message, ts)
		 VALUES (?, ?, 'dep_1', 'node_1', ?, 'stdout', ?, ?, ?)`,
		[orgId, projectId, options.source ?? 'runtime', options.level ?? 'info', message, clock],
	);
}





function cleanDrains() {
	for (const drain of core.logDrains.list(platformOwner)) core.logDrains.delete(platformOwner, drain.id);
}

beforeEach(() => {
	calls = [];
	answer = () => new Response('', { status: 202 });
	resolved = {};
	clock += 60_000;
});

afterAll(() => {
	sql.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('log drains: secrets and views', () => {
	afterAll(cleanDrains);

	test('header values and the signing secret never come back; the URL is masked', () => {
		const result = core.logDrains.create(admin, {
			name: 'secretive',
			kind: 'webhook',
			url: 'https://logs.example.com/in?api_key=topsecret&dataset=prod',
			headers: { Authorization: 'Bearer hunter2' },
		});
		expect(result.signingSecret).toMatch(/^whsec_/);
		const view = core.logDrains.get(viewer, result.drain.id);
		expect(view.url).toBe('https://logs.example.com/in?api_key=***&dataset=***');
		expect(view.headerNames).toEqual(['Authorization']);
		expect(view.signed).toBe(true);
		expect(view.status).toBe('pending');
		const text = JSON.stringify(view);
		expect(text).not.toContain('hunter2');
		expect(text).not.toContain('topsecret');
		expect(text).not.toContain(result.signingSecret!);
		const stored = JSON.stringify(sql.query('SELECT * FROM log_drains WHERE id = ?').get(result.drain.id));
		expect(stored).not.toContain('hunter2');
		expect(stored).not.toContain(result.signingSecret!);
		const audit = JSON.stringify(core.audit.list({ principal: admin, resource: 'log_drain' }));
		expect(audit).not.toContain('hunter2');
		expect(audit).not.toContain('topsecret');
	});
});

describe('log drains: delivery', () => {
	afterAll(cleanDrains);

	test('egress: private addresses are refused unless a platform admin allowed them', async () => {
		cleanDrains();
		resolved['logs.internal-lan.example'] = ['192.168.1.20'];
		const { drain } = core.logDrains.create(admin, { name: 'sneaky', kind: 'webhook', url: 'https://logs.internal-lan.example/in' });
		appLog('org_1', 'prj_a', 'should not leave');
		await core.logDrains.deliverDue();
		expect(calls).toHaveLength(0);
		const view = core.logDrains.get(admin, drain.id);
		expect(view.delivery.lastError).toMatch(/private address \(192\.168\.1\.20\)/);
		expect(view.delivery.droppedLines).toBe(1);

		const test = await core.logDrains.test(admin, drain.id);
		expect(test.ok).toBe(false);
		expect(calls).toHaveLength(0);

		const lan = core.logDrains.create(platformOwner, {
			name: 'lan',
			kind: 'webhook',
			url: 'http://192.168.1.20:9000/in',
			allowPrivateNetwork: true,
		});
		const allowed = await core.logDrains.test(platformOwner, lan.drain.id);
		expect(allowed.ok).toBe(true);
		expect(calls.map((call) => call.url)).toEqual(['http://192.168.1.20:9000/in']);
	});
});
