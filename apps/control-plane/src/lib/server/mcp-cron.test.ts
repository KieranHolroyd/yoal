import { afterAll, describe, expect, mock, test } from 'bun:test';
import { principalStub } from './principal-stub.test-support';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { LocalObjectStore, buildPrincipal, createCore, type Core } from '@yoal/core';
import { createDb } from '@yoal/db';

/** The cron MCP tools (docs/CRON.md §7, D289) against a real core; HTTP calls go to a fake fetch. */

const dir = mkdtempSync(join(tmpdir(), 'yoal-mcp-cron-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const realCore: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		features: { ...DEFAULT_FEATURES, CRON: true }
	}
});
const calls: string[] = [];
realCore.cron.resolveHost = async () => ['93.184.216.34'];
realCore.cron.fetch = async (url) => {
	calls.push(url);
	return new Response('pong', { status: 200 });
};

mock.module('./core', () => ({ core: realCore }));
mock.module('./config', () => ({ platformOrigin: 'https://control.test', authSecret: 'test-secret' }));
mock.module('./principal', () => principalStub({ principalFromMcp: () => null }));

const { yoalToolDefinitions } = await import('./mcp');
const { assistantTools } = await import('./assistant/tools');

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer' });

const TOOLS = [
	'list_cron_schedules',
	'get_cron_schedule',
	'preview_cron_schedule',
	'get_cron_runs',
	'create_cron_schedule',
	'update_cron_schedule',
	'pause_cron_schedule',
	'resume_cron_schedule',
	'run_cron_schedule',
	'delete_cron_schedule'
];

async function call(principal: typeof owner, name: string, args: Record<string, unknown>) {
	const tool = assistantTools(principal).find((entry) => entry.name === name);
	if (!tool) throw new Error(`no tool ${name}`);
	const result = await tool.run(args);
	return { ok: result.ok, text: result.text, body: result.ok ? (JSON.parse(result.text) as Record<string, any>) : null };
}

describe('cron MCP tools', () => {
	test('are registered; the assistant confirms create, update, run and delete and hides writes from viewers', () => {
		const names = new Set(yoalToolDefinitions(owner).map((entry) => entry.name));
		for (const name of TOOLS) expect(names.has(name)).toBe(true);
		const tools = new Map(assistantTools(owner).map((entry) => [entry.name, entry]));
		// Creating or changing a schedule sets up calls that repeat as the person, as a log drain does.
		for (const name of ['create_cron_schedule', 'update_cron_schedule', 'run_cron_schedule', 'delete_cron_schedule']) expect(tools.get(name)?.destructive).toBe(true);
		// Reads, and pausing (always safe), run without a click.
		for (const name of ['list_cron_schedules', 'get_cron_runs', 'preview_cron_schedule', 'pause_cron_schedule']) expect(tools.get(name)?.destructive).toBe(false);
		const forViewer = new Set(assistantTools(viewer).map((entry) => entry.name));
		for (const name of ['create_cron_schedule', 'update_cron_schedule', 'pause_cron_schedule', 'resume_cron_schedule', 'run_cron_schedule', 'delete_cron_schedule'])
			expect(forViewer.has(name)).toBe(false);
		expect(forViewer.has('list_cron_schedules')).toBe(true);
		expect(forViewer.has('get_cron_runs')).toBe(true);
	});

	test('private-network egress is not offered over MCP', () => {
		const create = yoalToolDefinitions(owner).find((entry) => entry.name === 'create_cron_schedule')!;
		expect(JSON.stringify(create)).not.toContain('allowPrivateNetwork');
	});

	test('preview, create (secret once, headers never), run and read back', async () => {
		const preview = await call(owner, 'preview_cron_schedule', { schedule: '0 9 * * 1-5', timezone: 'Europe/London', count: 2 });
		expect(preview.body?.times).toHaveLength(2);
		const created = await call(owner, 'create_cron_schedule', {
			name: 'ping',
			schedule: '*/5 * * * *',
			target: { type: 'http', url: 'https://example.com/hook', headers: { Authorization: 'Bearer s3cret' }, sign: true }
		});
		expect(created.ok).toBe(true);
		expect(created.body).toMatchObject({ name: 'ping', target: { headerNames: ['Authorization'] }, allowPrivateNetwork: false });
		expect(created.body?.signingSecret).toMatch(/^whsec_/);
		expect(created.text).not.toContain('s3cret');
		expect(created.body?.nextSteps.join(' ')).toContain('signing secret');
		const got = await call(owner, 'get_cron_schedule', { name: 'ping' });
		expect(got.body?.signingSecret).toBeUndefined();

		const ran = await call(owner, 'run_cron_schedule', { name: 'ping', waitSeconds: 5 });
		expect(ran.body?.run).toMatchObject({ status: 'succeeded', statusCode: 200, trigger: 'manual' });
		expect(calls).toEqual(['https://93.184.216.34/hook']);
		const tested = await call(owner, 'run_cron_schedule', { name: 'ping', test: true, waitSeconds: 5 });
		expect(tested.body?.run).toMatchObject({ trigger: 'test', status: 'succeeded' });

		const history = await call(owner, 'get_cron_runs', { name: 'ping' });
		expect(history.body?.runs).toHaveLength(2);
		const one = await call(owner, 'get_cron_runs', { runId: ran.body!.run.id });
		expect(one.body?.run.id).toBe(ran.body!.run.id);

		const listed = await call(viewer, 'list_cron_schedules', {});
		expect(listed.body?.schedules.map((item: { name: string }) => item.name)).toEqual(['ping']);
		const all = await call(owner, 'list_cron_schedules', { all: true });
		expect(all.body?.schedules.some((item: { kind: string }) => item.kind === 'cron')).toBe(true);
	});

	test('pause, resume, update and delete', async () => {
		expect((await call(owner, 'pause_cron_schedule', { name: 'ping' })).body).toMatchObject({ enabled: false, nextRunAt: null });
		expect((await call(owner, 'resume_cron_schedule', { name: 'ping' })).body).toMatchObject({ enabled: true, status: 'active' });
		const updated = await call(owner, 'update_cron_schedule', { name: 'ping', schedule: '@hourly', timezone: 'Europe/London' });
		expect(updated.body).toMatchObject({ schedule: '@hourly', timezone: 'Europe/London', target: { headerNames: ['Authorization'] } });
		expect((await call(owner, 'delete_cron_schedule', { name: 'ping' })).body).toEqual({ deleted: true });
		expect((await call(owner, 'list_cron_schedules', {})).body?.schedules).toEqual([]);
	});

	test('errors come back as tool errors', async () => {
		const bad = await call(owner, 'create_cron_schedule', { name: 'bad', schedule: '@sometimes', target: { type: 'http', url: 'https://x.example' } });
		expect(bad.ok).toBe(false);
		const missing = await call(owner, 'get_cron_runs', {});
		expect(missing.ok).toBe(false);
		const nope = await call(owner, 'run_cron_schedule', { name: 'nope', waitSeconds: 0 });
		expect(nope.ok).toBe(false);
		expect(nope.text).toMatch(/not found/i);
	});
});
