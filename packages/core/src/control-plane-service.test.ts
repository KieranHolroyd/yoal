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

const dir = mkdtempSync(join(tmpdir(), 'yoal-control-service-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function flags(control: boolean): FeatureFlags {
	return new Proxy({} as FeatureFlags, {
		get: (_target, property) => (property === 'CONTROL_STANDBY' ? control : false),
	});
}

function open(options: { control: boolean; role?: 'primary' | 'standby'; objectStore?: MemoryObjectStore; dataDir?: string }): Core {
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
});
