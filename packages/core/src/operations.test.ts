import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationLimits, type OperationView } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';
const dir = mkdtempSync(join(tmpdir(), 'yoal-ops-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

const core: Core = createCore({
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
		now: () => clock,
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_o', orgId: 'org_ops', role: 'owner' });
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_ops', role: 'owner', platformAdmin: true });
const deployer = buildPrincipal({ kind: 'user', userId: 'user_d', orgId: 'org_ops', role: 'deployer' });
const agent = buildPrincipal({ kind: 'mcp', userId: 'user_o', orgId: 'org_ops', role: 'owner', clientId: 'claude' });
const otherOrg = buildPrincipal({ kind: 'user', userId: 'user_x', orgId: 'org_other', role: 'owner' });
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });
const sql = opened.sqlite;
const count = (query: string, ...args: Array<string | number>) =>
	sql.query<{ n: number }, Array<string | number>>(`SELECT COUNT(*) AS n FROM ${query}`).get(...args)!.n;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function project(slug: string, options: { deploy?: boolean; principal?: typeof owner } = {}) {
	const principal = options.principal ?? owner;
	await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	const row = core.projects.requireRow(principal, slug);
	if (options.deploy) await core.uploads.deployInline(principal, row, [file('index.html', `<h1>${slug}</h1>`)]);
	return core.projects.requireRow(principal, slug);
}

async function settle(principal: typeof owner, op: OperationView): Promise<OperationView> {
	await core.operations.settled(op.id);
	return core.operations.get(principal, op.id);
}

async function run(principal: typeof owner, input: Parameters<Core['operations']['create']>[1]) {
	return settle(principal, core.operations.create(principal, input));
}

describe('bulk project operations', () => {
	test('purge only accepts trashed projects and removes everything they own', async () => {
		const live = await project('purge-live', { deploy: true });
		const doomed = await project('purge-doomed', { deploy: true });
		sql.run(
			`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, status, spec_json, memory_mb, created_at, updated_at)
			 VALUES ('wl_doomed', 'org_ops', ?, 'dep_x', 'node_x', 'process', 'running', '{}', 256, ?, ?)`,
			[doomed.id, clock, clock],
		);
		sql.run(
			`INSERT INTO domains (id, org_id, project_id, hostname, status, verification_token, created_at)
			 VALUES ('dom_doomed', 'org_ops', ?, 'doomed.example.com', 'pending', 'tok', ?)`,
			[doomed.id, clock],
		);
		await core.projects.softDelete(owner, 'purge-doomed');

		const plan = await run(owner, { action: 'project.purge', targets: ['purge-live', 'purge-doomed'] });
		expect(core.operations.items(owner, plan.id).items.map((item) => [item.label, item.verdict, item.reason])).toEqual([
			['purge-live', 'blocked', 'not_in_trash'],
			['purge-doomed', 'ok', null],
		]);
		expect(core.operations.items(owner, plan.id).items[1]!.flags).toEqual(expect.arrayContaining(['live', 'custom_domain']));
		const done = await settle(owner, core.operations.apply(owner, plan.id));
		expect(done.status).toBe('succeeded');

		expect(sql.query('SELECT 1 FROM projects WHERE id = ?').get(doomed.id)).toBeNull();
		for (const table of ['deployments', 'workloads', 'environments', 'domains'])
			expect(count(`${table} WHERE project_id = ?`, doomed.id)).toBe(0);
		expect(count("audit_log WHERE action = 'domain.delete' AND resource_id = 'dom_doomed'")).toBe(1);
		expect(sql.query('SELECT 1 FROM projects WHERE id = ?').get(live.id)).not.toBeNull();
	});

	test('permissions and surfaces are enforced', async () => {
		await project('perm-target');
		expect(() => core.operations.create(deployer, { action: 'project.delete', targets: ['perm-target'] })).toThrow(
			/project:delete/,
		);
		// Agents never get irreversible actions (D29).
		expect(() => core.operations.create(agent, { action: 'project.purge', targets: ['perm-target'] })).toThrow(/not available to MCP/);
		expect(() => core.operations.create(agent, { action: 'prune' })).toThrow(/not available to MCP/);
		expect(() =>
			core.operations.create(agent, {
				action: 'project.delete',
				targets: Array.from({ length: operationLimits.mcpTargets + 1 }, (_value, index) => `p-${index}`),
			}),
		).toThrow(/At most 25/);
		expect(core.operations.actions(agent).map((action) => action.id)).toEqual(['project.delete', 'project.restore']);
		expect(core.operations.actions(deployer).map((action) => action.id)).toEqual(['project.restore']);

		// Another org can neither see nor act on the operation, nor on these projects.
		const op = await run(owner, { action: 'project.delete', targets: ['perm-target'] });
		expect(() => core.operations.get(otherOrg, op.id)).toThrow(/not found/);
		const foreign = await run(otherOrg, { action: 'project.delete', targets: ['perm-target'] });
		expect(core.operations.items(otherOrg, foreign.id).items[0]).toMatchObject({ verdict: 'skip', reason: 'not_found' });
		// Only the planner applies their plan.
		expect(() => core.operations.apply(admin, op.id)).toThrow(/only the person who planned it/);
		core.operations.cancel(owner, op.id);
	});

	test('fractional limits are floored before they reach SQLite LIMIT', async () => {
		await project('limit-target');
		const plan = await run(owner, { action: 'project.delete', targets: ['limit-target'] });
		expect(core.operations.items(owner, plan.id, { limit: 1.5 }).items).toHaveLength(1);
		expect(core.operations.items(owner, plan.id, { limit: 0.5 }).items).toHaveLength(1);
		expect(core.operations.list(owner, { limit: 2.5 }).length).toBeGreaterThan(0);
		expect(core.operations.list(owner, { limit: 0.5 }).length).toBeGreaterThan(0);
		core.operations.cancel(owner, plan.id);
	});
});
