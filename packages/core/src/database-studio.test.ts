import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	databaseStudioHost,
	DEFAULT_FEATURES,
} from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-database-studio-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-11-06T10:00:00Z');
const features = { ...DEFAULT_FEATURES, ORG_NETWORKS: true, DB_STUDIO: true, DB_TLS: false };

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
		features,
	},
});

// These tests are about sessions: stand in for a node that confirms every read-only principal at
// once (track G has its own tests in database-studio-principal.test.ts).
opened.sqlite.run(`CREATE TRIGGER test_principal_ready AFTER UPDATE OF studio_ro_generation ON databases
	BEGIN UPDATE databases SET studio_ro_ready_generation = NEW.studio_ro_generation WHERE id = NEW.id; END`);

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
let edgeId = '';
let databaseId = '';

function closeAll(): void {
	opened.sqlite.run(
		"UPDATE database_studio_sessions SET closed_at = ?, close_reason = 'closed' WHERE closed_at IS NULL",
		[clock],
	);
}

afterEach(() => closeAll());

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('native database studio sessions', () => {
	beforeAll(() => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		edgeId = joined.nodeId;
		databaseId = core.databases.create(owner, { name: 'studio-db', memoryMb: 128 }).id;
		core.databases.applyHeartbeat(edgeId, [{ id: databaseId, status: 'running', restarts: 0 }]);
	});

	test('endpoint returns the token and the view never does', () => {
		const view = core.databaseStudio.open(owner, 'studio-db');
		const endpoint = core.databaseStudio.endpoint(owner, 'studio-db');
		expect(endpoint).toMatchObject({
			sessionId: view.sessionId,
			host: databaseStudioHost(edgeId),
			nodeId: edgeId,
			engine: 'postgres',
			readOnly: true,
			expiresAt: view.expiresAt,
		});
		expect(endpoint.token.length).toBeGreaterThanOrEqual(40);
		expect(JSON.stringify(core.databaseStudio.view(owner, 'studio-db'))).not.toContain(endpoint.token);
		expect(JSON.stringify(view)).not.toContain(endpoint.token);
		expect(JSON.stringify(core.audit.list({ orgId: 'org_1', limit: 500 }))).not.toContain(endpoint.token);

		// Last-used is coalesced to one write a minute.
		const lastUsed = core.databaseStudio.view(owner, 'studio-db').lastUsedAt;
		clock += 30_000;
		core.databaseStudio.endpoint(owner, 'studio-db');
		expect(core.databaseStudio.view(owner, 'studio-db').lastUsedAt).toBe(lastUsed);
		clock += 31_000;
		core.databaseStudio.endpoint(owner, 'studio-db');
		expect(core.databaseStudio.view(owner, 'studio-db').lastUsedAt).toBe(new Date(clock).toISOString());

		// An expired session is closed and refused.
		clock = Date.parse(view.expiresAt!) + 1;
		expect(() => core.databaseStudio.endpoint(owner, 'studio-db')).toThrow(
			'The database studio session has expired. Open it again.',
		);
		expect(core.databaseStudio.view(owner, 'studio-db').active).toBe(false);
		expect(core.databaseStudio.tick()).toBe(0);
	});
});

describe('saved studio queries (D412)', () => {
	const other = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

	test('save, replace by name, list newest first and delete; private to the person', () => {
		const first = core.databaseStudio.saveQuery(owner, 'studio-db', { name: 'Orders', input: 'select * from orders' });
		clock += 1_000;
		core.databaseStudio.saveQuery(owner, 'studio-db', { name: 'Users', input: 'select * from users' });
		clock += 1_000;
		const replaced = core.databaseStudio.saveQuery(owner, 'studio-db', { name: 'Orders', input: 'select id from orders' });
		expect(replaced.id).toBe(first.id);
		expect(core.databaseStudio.listSaved(owner, 'studio-db').map((query) => [query.name, query.input])).toEqual([
			['Orders', 'select id from orders'],
			['Users', 'select * from users'],
		]);
		expect(core.databaseStudio.listSaved(other, 'studio-db')).toEqual([]);
		expect(() => core.databaseStudio.deleteSaved(other, 'studio-db', first.id)).toThrow();
		core.databaseStudio.deleteSaved(owner, 'studio-db', first.id);
		expect(core.databaseStudio.listSaved(owner, 'studio-db').map((query) => query.name)).toEqual(['Users']);
	});

	test('rejects an empty query and a system principal', () => {
		expect(() => core.databaseStudio.saveQuery(owner, 'studio-db', { name: 'x', input: '' })).toThrow();
		const system = { ...owner, kind: 'system' as const };
		expect(() => core.databaseStudio.listSaved(system, 'studio-db')).toThrow('interactive');
	});
});
