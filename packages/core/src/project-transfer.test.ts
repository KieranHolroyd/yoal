import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, migrate } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import {
	PROJECT_BLOCKING_TABLES,
	PROJECT_DROPPED_TABLES,
	PROJECT_KEPT_TABLES,
	PROJECT_MOVED_TABLES,
	PROJECT_SPECIAL_TABLES,
	RESOURCE_KEPT_TABLES,
	RESOURCE_MOVED_TABLES,
} from './project-transfer.ts';

/** docs/ORGANISATIONS.md O12: moving a project, and what moves with it, to another org. */

describe('project transfer manifest', () => {
	const sqlite = new Database(':memory:');
	migrate(sqlite);
	const tables = sqlite
		.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence'")
		.all()
		.map((row) => row.name);
	const columns = (table: string) => new Set(sqlite.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));

	test('every project_id table is moved, kept, dropped, blocking or special, exactly once', () => {
		const classified = [
			...PROJECT_MOVED_TABLES.map((entry) => entry.table),
			...PROJECT_KEPT_TABLES,
			...PROJECT_DROPPED_TABLES,
			...PROJECT_BLOCKING_TABLES,
			...PROJECT_SPECIAL_TABLES,
		];
		expect(classified.length).toBe(new Set(classified).size);
		const withProject = tables.filter((table) => columns(table).has('project_id')).sort();
		expect([...classified].sort()).toEqual(withProject);
	});

	test('every table keyed by a database, storage instance or broker (and no project) is classified', () => {
		const moved = Object.values(RESOURCE_MOVED_TABLES).flat().map((entry) => entry.table);
		const classified = new Set<string>([...moved, ...RESOURCE_KEPT_TABLES]);
		const keyed = tables.filter((table) => {
			const cols = columns(table);
			return !cols.has('project_id') && ['database_id', 'storage_id', 'broker_id'].some((column) => cols.has(column));
		});
		expect(keyed.filter((table) => !classified.has(table))).toEqual([]);
		for (const entry of Object.values(RESOURCE_MOVED_TABLES).flat()) expect(columns(entry.table).has(entry.column)).toBe(true);
		for (const entry of PROJECT_MOVED_TABLES) expect(columns(entry.table).has(entry.column)).toBe(true);
	});
});

describe('moving a project', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-project-transfer-'));
	const opened = createDb({ path: ':memory:' });
	const sqlite = opened.sqlite;
	let core: Core;

	const owner = (orgId: string): Principal => buildPrincipal({ kind: 'user', userId: 'alice', orgId, role: 'owner' });

	/** Insert a row, filling every NOT NULL column without a default that `values` leaves out. */
	function insert(table: string, values: Record<string, string | number | null>) {
		const row = { ...values };
		for (const column of sqlite.query<{ name: string; notnull: number; dflt_value: unknown; pk: number; type: string }, []>(`PRAGMA table_info(${table})`).all())
			if (column.notnull && column.dflt_value === null && !(column.name in row))
				row[column.name] = /INT/i.test(column.type) ? 1 : `${column.name}-x`;
		const keys = Object.keys(row);
		sqlite.run(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((key) => row[key]!));
	}

	beforeEach(() => {
		sqlite.exec(`
			CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, email TEXT, name TEXT, role TEXT, lastOrganizationId TEXT);
			CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, logo TEXT, createdAt TEXT, metadata TEXT);
			CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
			DELETE FROM user; DELETE FROM organization; DELETE FROM member; DELETE FROM projects; DELETE FROM secrets;
			DELETE FROM databases; DELETE FROM database_attachments; DELETE FROM git_sources; DELETE FROM iam_bindings; DELETE FROM audit_log;
		`);
		sqlite.run("INSERT INTO user (id, email, name) VALUES ('alice', 'alice@example.test', 'Alice')");
		sqlite.run("INSERT INTO organization (id, name, slug, createdAt) VALUES ('org_a', 'Acme', 'acme', 'x'), ('org_b', 'Bravo', 'bravo', 'x')");
		sqlite.run(
			"INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m1', 'org_a', 'alice', 'owner', 'x'), ('m2', 'org_b', 'alice', 'owner', 'x')",
		);
		core = createCore({
			db: opened.db,
			sqlite,
			version: '0.1.0',
			config: {
				dataDir: dir,
				platformOrigin: 'https://control.test',
				contentDomain: 'sites.test',
				objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
				masterKey: new Uint8Array(32).fill(7),
				siteCookieSecret: 'site-cookie-secret-123',
				objectStoreSecret: 'object-secret-123',
				desiredAgentVersion: '0.1.0',
			},
		});
	});

	afterAll(() => {
		sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function setUp() {
		await core.projects.create(owner('org_a'), { name: 'web', slug: 'web', runtime: 'static', placement: 'edge' } as never);
		const project = core.projects.requireRow(owner('org_a'), 'web');
		await core.secrets.set(owner('org_a'), { name: 'API_KEY', value: 'hunter2', projectId: project.id });
		insert('git_sources', { id: 'git_1', org_id: 'org_a', project_id: project.id, webhook_secret: core.secrets.seal('org_a', 'hook-secret') });
		insert('databases', {
			id: 'db_1',
			org_id: 'org_a',
			name: 'main',
			engine: 'postgres',
			owner_secret: core.secrets.seal('org_a', 'owner-pw'),
			monitor_secret: core.secrets.seal('org_a', 'monitor-pw'),
			// A value sealed inside JSON is found too.
			stats_json: JSON.stringify({ nested: core.secrets.seal('org_a', 'nested-pw') }),
			host_port: 15432,
		});
		insert('database_attachments', { id: 'att_1', org_id: 'org_a', database_id: 'db_1', project_id: project.id });
		return project;
	}

	test('the project, its secrets and its own database move, re-sealed for the target', async () => {
		const project = await setUp();
		const plan = core.projectTransfers.plan(owner('org_a'), 'web', { orgId: 'org_b' });
		expect(plan.blockers).toEqual([]);
		expect(plan.moves.databases).toEqual(['main']);

		const result = await core.projectTransfers.transfer(owner('org_a'), 'web', { orgId: 'org_b' });
		expect(result).toMatchObject({ moved: true });
		expect((result as { resealed: number }).resealed).toBeGreaterThanOrEqual(5);

		expect(core.projects.requireRow(owner('org_b'), 'web').id).toBe(project.id);
		expect(() => core.projects.requireRow(owner('org_a'), 'web')).toThrow();

		const secret = sqlite.query<{ org_id: string; ciphertext: string; nonce: string }, []>('SELECT org_id, ciphertext, nonce FROM secrets').get()!;
		expect(secret.org_id).toBe('org_b');
		expect(() => core.secrets.reencrypt('org_b', 'org_b', secret)).not.toThrow();
		expect(() => core.secrets.reencrypt('org_a', 'org_a', secret)).toThrow();

		const git = sqlite.query<{ org_id: string; webhook_secret: string }, []>('SELECT org_id, webhook_secret FROM git_sources').get()!;
		expect(git.org_id).toBe('org_b');
		expect(core.secrets.open('org_b', git.webhook_secret)).toBe('hook-secret');

		const db = sqlite.query<{ org_id: string; owner_secret: string; monitor_secret: string; stats_json: string }, []>('SELECT * FROM databases').get()!;
		expect(db.org_id).toBe('org_b');
		expect(core.secrets.open('org_b', db.owner_secret)).toBe('owner-pw');
		expect(core.secrets.open('org_b', db.monitor_secret)).toBe('monitor-pw');
		expect(core.secrets.open('org_b', (JSON.parse(db.stats_json) as { nested: string }).nested)).toBe('nested-pw');
		expect(sqlite.query("SELECT org_id FROM database_attachments WHERE id = 'att_1'").get()).toEqual({ org_id: 'org_b' });

		// Both orgs keep a record of it.
		expect(sqlite.query("SELECT org_id, action FROM audit_log WHERE action LIKE 'project.transfer.%' ORDER BY action").all()).toEqual([
			{ org_id: 'org_b', action: 'project.transfer.in' },
			{ org_id: 'org_a', action: 'project.transfer.out' },
		]);
	});

	test('a database another project also uses blocks the move, and nothing changes', async () => {
		await setUp();
		await core.projects.create(owner('org_a'), { name: 'backend', slug: 'backend', runtime: 'static', placement: 'edge' } as never);
		const api = core.projects.requireRow(owner('org_a'), 'backend');
		insert('database_attachments', { id: 'att_2', org_id: 'org_a', database_id: 'db_1', project_id: api.id });
		const plan = core.projectTransfers.plan(owner('org_a'), 'web', { orgId: 'org_b' });
		expect(plan.blockers.join(' ')).toContain('also attached to backend');
		await expect(core.projectTransfers.transfer(owner('org_a'), 'web', { orgId: 'org_b' })).rejects.toThrow('cannot move yet');
		expect(sqlite.query("SELECT org_id FROM projects WHERE slug = 'web'").get()).toEqual({ org_id: 'org_a' });
	});

	test('only a member of the target with project:create may move it there, from a session', async () => {
		await setUp();
		sqlite.run("UPDATE member SET role = 'viewer' WHERE id = 'm2'");
		expect(() => core.projectTransfers.plan(owner('org_a'), 'web', { orgId: 'org_b' })).toThrow();
		expect(() => core.projectTransfers.plan(owner('org_a'), 'web', { orgId: 'org_c' })).toThrow('not a member');
		const key = { ...owner('org_a'), credential: 'apiKey' as const };
		expect(() => core.projectTransfers.plan(key, 'web', { orgId: 'org_b' })).toThrow('dashboard');
	});
});
