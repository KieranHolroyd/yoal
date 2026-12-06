import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { databaseAlias, DEFAULT_FEATURES } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { disposeTelemetryStore, testTelemetryStore } from './test-clickhouse.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-databases-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-11-04T10:00:00Z');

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
		features: { ...DEFAULT_FEATURES, ORG_NETWORKS: true, DB_TLS: false, SERVICE_ENDPOINTS: false },
	},
});
const telemetry = testTelemetryStore({ now: () => clock });
core.ctx.telemetry = telemetry;

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(async () => {
	await disposeTelemetryStore(telemetry);
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('managed databases', () => {
	let edgeToken = '';
	let edgeId = '';

	test('creates a postgres database on the edge with a loopback port', async () => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		edgeToken = joined.token;
		edgeId = joined.nodeId;

		const db = core.databases.create(owner, { name: 'main-db' });
		expect(db).toMatchObject({
			name: 'main-db',
			engine: 'postgres',
			version: '17',
			nodeId: edgeId,
			memoryMb: 256,
			status: 'pending',
			username: 'main_db',
			databaseName: 'main_db',
			internalHost: { process: '127.0.0.1:15432', container: `${databaseAlias(db.id)}:5432` },
			pooler: {
				enabled: true,
				port: 16432,
				host: {
					process: '127.0.0.1:16432',
					container: `${databaseAlias(db.id)}-pool:6432`,
				},
			},
		});
		expect(JSON.stringify(db)).not.toContain('password');
		expect(core.databases.create(owner, { name: 'second' }).internalHost.process).toBe('127.0.0.1:15433');
	});

	test('desired state carries the database profile but never its password', async () => {
		const state = await core.nodes.desiredState(edgeToken);
		const entry = state.workloads.find((workload) => workload.projectSlug === 'main-db');
		expect(entry).toMatchObject({
			runtime: 'container',
			image: 'docker.io/library/postgres:17-alpine',
			port: 15432,
			upstream: '127.0.0.1:15432',
			database: { engine: 'postgres', version: '17' },
			pooler: { port: 16432 },
			env: { POSTGRES_USER: 'main_db', POSTGRES_DB: 'main_db', PGDATA: '/data/pgdata' },
		});
		const creds = core.databases.credentials(owner, 'main-db');
		expect(JSON.stringify(state)).not.toContain(creds.password);

		const activation = core.workloads.activation(edgeId, entry!.id);
		expect(activation.activationVersion).toBe(entry!.activationVersion);
		expect(activation.env.POSTGRES_PASSWORD).toBe(creds.password);
		expect(activation.monitor).toMatchObject({ monitorUser: 'yoal_monitor', ownerUser: 'main_db', port: 15432 });
		expect(() => core.workloads.activation('nod_other', entry!.id)).toThrow();
	});

	test('rotates the owner secret only after the node confirms ALTER ROLE', async () => {
		const before = core.databases.credentials(owner, 'main-db').password;
		const rotation = core.databases.rotateCredentials(owner, 'main-db', { role: 'owner' });
		expect(rotation).toMatchObject({ role: 'owner', status: 'pending' });
		expect(() => core.databases.rotateCredentials(owner, 'main-db', { role: 'owner' })).toThrow(/already running/);
		const state = await core.nodes.desiredState(edgeToken);
		expect(state.databaseRotations.some((task) => task.id === rotation.id)).toBe(true);
		const activation = core.databases.rotationActivation(edgeId, rotation.id);
		expect(activation.password).not.toBe(before);
		expect(core.databases.credentials(owner, 'main-db').password).toBe(before);

		core.databases.applyRotationResults(edgeId, [
			{
				taskId: rotation.id,
				databaseId: rotation.databaseId,
				role: 'owner',
				status: 'ok',
			},
		]);
		expect(core.databases.credentials(owner, 'main-db').password).toBe(activation.password);
		expect(core.databases.rotations(owner, 'main-db')[0]).toMatchObject({ status: 'ok' });
		const ownerCredential = core.databases.listCredentials(owner, 'main-db').find((item) => item.role === 'owner')!;
		expect(core.databases.revealCredential(owner, 'main-db', ownerCredential.id).password).toBe(activation.password);
	});
});
