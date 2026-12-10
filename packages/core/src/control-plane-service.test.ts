import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { FeatureFlags } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { MemoryObjectStore } from './object-store/memory.ts';
import { CONTROL_LEASE_KEY } from './ha-lease.ts';
import { CONTROL_EPOCH_FILE } from './control-plane-service.ts';
import { recordPlatformEnv, type PlatformEnvChange } from './platform-env-sync.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-control-service-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function flags(control: boolean): FeatureFlags {
	return new Proxy({} as FeatureFlags, {
		get: (_target, property) => (property === 'CONTROL_STANDBY' ? control : false),
	});
}

function open(options: {
	control: boolean;
	role?: 'primary' | 'standby';
	objectStore?: MemoryObjectStore;
	dataDir?: string;
	platformEnvApply?: (change: PlatformEnvChange) => void;
}): Core {
	const opened = createDb({ path: ':memory:' });
	return createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.16.3',
		config: {
			dataDir: options.dataDir ?? join(dir, options.control ? (options.role ?? 'primary') : 'off'),
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: options.objectStore ?? new MemoryObjectStore({ now: () => Date.now() }),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.16.3',
			controlNodeId: 'nod_a',
			...(options.role ? { controlRole: options.role } : {}),
			features: flags(options.control),
			...(options.platformEnvApply ? { platformEnvApply: options.platformEnvApply } : {}),
			now: () => Date.now(),
		},
	});
}

describe('ControlPlaneService (W9-SPEC §4)', () => {
	test('the durable epoch never goes backwards: a fresh primary starts above the file and the file keeps the max', async () => {
		const store = new MemoryObjectStore();
		const dataDir = join(dir, 'epoch-floor');
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(dataDir, CONTROL_EPOCH_FILE), `${JSON.stringify({ epoch: 5 })}\n`);
		const core = open({ control: true, role: 'primary', objectStore: store, dataDir });
		await core.controlPlane.start();
		core.controlPlane.stop();
		const lease = await store.readVersioned(CONTROL_LEASE_KEY);
		expect(JSON.parse(lease.body ?? '{}').epoch).toBeGreaterThanOrEqual(6);
		expect(JSON.parse(readFileSync(join(dataDir, CONTROL_EPOCH_FILE), 'utf8')).epoch).toBeGreaterThanOrEqual(6);
	});

	test('a restarted primary does not apply its own older settings record before it takes the lease back', async () => {
		const applied: PlatformEnvChange[] = [];
		const core = open({ control: true, role: 'primary', dataDir: join(dir, 'env-own'), platformEnvApply: (change) => applied.push(change) });
		// The record this host wrote before the restart names a setting its new yoal.env no longer has.
		recordPlatformEnv(core.ctx, { ...process.env, YOAL_FEATURE_SLO_OBJECTS: '1' }, 'nod_a');
		await core.controlPlane.start();
		core.controlPlane.stop();
		expect(applied).toEqual([]);
	});

	test('a standby still applies the record another node wrote', async () => {
		const applied: PlatformEnvChange[] = [];
		const core = open({ control: true, role: 'standby', dataDir: join(dir, 'env-peer'), platformEnvApply: (change) => applied.push(change) });
		recordPlatformEnv(core.ctx, { ...process.env, YOAL_FEATURE_SLO_OBJECTS: '1' }, 'nod_b');
		await core.controlPlane.start();
		core.controlPlane.stop();
		expect(applied.map((change) => change.set)).toEqual([{ YOAL_FEATURE_SLO_OBJECTS: '1' }]);
	});
});
