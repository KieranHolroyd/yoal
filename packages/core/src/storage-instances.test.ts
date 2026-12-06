import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, storageAlias } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { disposeTelemetryStore, testTelemetryStore } from './test-clickhouse.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-storage-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-11-05T10:00:00Z');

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
		features: { ...DEFAULT_FEATURES, ORG_NETWORKS: true, SERVICE_ENDPOINTS: false },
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

describe('managed object storage', () => {
	let edgeToken = '';
	let edgeId = '';

	test('creates a private RustFS instance on the edge with a loopback port and buckets', () => {
		const edge = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		edgeToken = edge.token;
		edgeId = edge.nodeId;

		const st = core.storage.create(owner, { name: 'media', buckets: ['uploads', 'avatars'] });
		expect(st).toMatchObject({
			name: 'media',
			engine: 'rustfs',
			version: '1.0.4',
			nodeId: edgeId,
			memoryMb: 512,
			status: 'pending',
			public: false,
			publicUrl: null,
			region: 'us-east-1',
			internalEndpoint: { process: 'http://127.0.0.1:19000', container: `http://${storageAlias(st.id)}:9000` },
		});
		expect(st.id).toStartWith('st_');
		expect(st.buckets.map((bucket) => [bucket.name, bucket.access, bucket.state])).toEqual([
			['avatars', 'private', 'ready'],
			['uploads', 'private', 'ready'],
		]);
		expect(JSON.stringify(st)).not.toMatch(/secret/i);
		expect(core.storage.create(owner, { name: 'scratch' }).internalEndpoint.process).toBe('http://127.0.0.1:19001');
	});

	test('desired state carries the storage profile and buckets but never a secret key', async () => {
		const state = await core.nodes.desiredState(edgeToken);
		const entry = state.workloads.find((workload) => workload.projectSlug === 'media')!;
		expect(entry).toMatchObject({
			runtime: 'container',
			image: 'docker.io/rustfs/rustfs:1.0.4',
			port: 19000,
			upstream: '127.0.0.1:19000',
			healthPath: '/health',
			env: { RUSTFS_VOLUMES: '/data', RUSTFS_CONSOLE_ENABLE: 'false', RUSTFS_OBS_LOG_DIRECTORY: '' },
			objectStorage: {
				engine: 'rustfs',
				version: '1.0.4',
				buckets: [
					{ name: 'avatars', access: 'private' },
					{ name: 'uploads', access: 'private' },
				],
				users: [],
				deleteBuckets: [],
			},
		});
		const creds = core.storage.credentials(owner, 'media');
		expect(creds.accessKeyId).toMatch(/^SKR[A-Z2-7]{17}$/);
		expect(JSON.stringify(state)).not.toContain(creds.secretAccessKey);
		expect(state.storageRoutes).toEqual([]);

		const activation = core.workloads.activation(edgeId, entry.id);
		expect(activation.activationVersion).toBe(entry.activationVersion);
		expect(activation.env).toEqual({ RUSTFS_ACCESS_KEY: creds.accessKeyId, RUSTFS_SECRET_KEY: creds.secretAccessKey });
		expect(activation.storageAdmin).toMatchObject({
			rootAccessKeyId: creds.accessKeyId,
			rootSecretAccessKey: creds.secretAccessKey,
			port: 19000,
			keysVersion: entry.objectStorage!.keysVersion,
			users: {},
		});
		expect(() => core.workloads.activation('nod_other', entry.id)).toThrow();
	});
});
