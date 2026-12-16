import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import type { Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { PlacementRefusalLog } from './placement-refusals.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-capacity-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.now();
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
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
		now: () => clock,
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('capacity overview (D473)', () => {
	const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'worker-a').token, name: 'worker-a' });

	test('needs a platform viewer', () => {
		expect(() => core.workloads.capacityOverview(member)).toThrow(/Platform admin/);
	});

	test('lists the largest holders per node and fleet-wide, with CPU', () => {
		const insertProject = (id: string, name: string) =>
			opened.sqlite.run(
				`INSERT INTO projects (id, org_id, slug, name, runtime, created_by, created_at, updated_at) VALUES (?, 'org_1', ?, ?, 'process', 'user_1', ?, ?)`,
				[id, id, name, clock, clock],
			);
		const insertWorkload = (id: string, project: string, memoryMb: number, cpus: number) =>
			opened.sqlite.run(
				`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, status, spec_json, memory_mb, cpus, created_at, updated_at)
				 VALUES (?, 'org_1', ?, 'dep_x', ?, 'process', 'running', '{}', ?, ?, ?, ?)`,
				[id, project, node.nodeId, memoryMb, cpus, clock, clock],
			);
		insertProject('prj_big', 'Big app');
		insertProject('prj_small', 'Small app');
		insertWorkload('wl_big', 'prj_big', 1024, 2);
		insertWorkload('wl_small', 'prj_small', 128, 1);

		const view = core.workloads.capacityOverview(admin);
		expect(view.consumers.map((row) => [row.name, row.memoryMb, row.cpuMillis])).toEqual([
			['Big app', 1024, 2000],
			['Small app', 128, 1000],
		]);
		expect(view.consumersByNode[node.nodeId]?.length).toBe(2);
		const row = view.nodes.find((item) => item.nodeId === node.nodeId)!;
		expect(row.reservedMemoryMb).toBe(1152);
		expect(row.reservedCpuMillis).toBe(3000);
		expect(view.fleet.reservedMemoryMb).toBe(1152);
		expect(view.fleet.freeMemoryMb).toBe(Math.max(0, view.fleet.memoryMb - 1152));
	});

	test('shows recent placement refusals, newest first', () => {
		core.workloads.placementRefusals.record({
			at: clock,
			kind: 'app',
			name: 'Too big',
			orgId: 'org_1',
			memoryMb: 999_999,
			message: 'No node has room.',
			rejections: [{ nodeId: node.nodeId, name: 'worker-a', reason: 'not enough memory' }],
		});
		const view = core.workloads.capacityOverview(admin);
		expect(view.refusals[0]).toMatchObject({ kind: 'app', name: 'Too big', rejections: [{ name: 'worker-a', reason: 'not enough memory' }] });
	});
});

describe('placement refusal log', () => {
	test('keeps the newest rows up to its limit', () => {
		const log = new PlacementRefusalLog(2);
		for (const name of ['a', 'b', 'c']) log.record({ at: 1, kind: 'app', name, orgId: null, memoryMb: null, message: 'no' });
		expect(log.recent().map((row) => row.name)).toEqual(['c', 'b']);
	});
});
