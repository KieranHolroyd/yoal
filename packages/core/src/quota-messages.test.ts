import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { createCore } from './index.ts';
import type { Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { quotaExceededMessage } from './quota.ts';

describe('quota messages (D472)', () => {
	test('a known request says what it needs and what is free', () => {
		expect(quotaExceededMessage('Workload memory', 'workloadMemoryMb', 2304, 2048, 'megabytes', 512)).toBe(
			'Workload memory quota (workloadMemoryMb) exceeded: this needs 512 MB, 256 MB of 2048 MB free. Delete unused resources or raise the quota.',
		);
	});

	test('free never goes below zero, and extra text sits before the advice', () => {
		const message = quotaExceededMessage('Databases', 'databases', 7, 5, 'count', 1, 'Largest: database a 512 MB.');
		expect(message).toBe('Databases quota (databases) exceeded: this needs 1, 0 of 5 free. Largest: database a 512 MB. Delete unused resources or raise the quota.');
	});

	test('without a request it keeps the used-of form', () => {
		expect(quotaExceededMessage('Registry images', 'registryBytes', 2048, 1024, 'bytes')).toContain('2.0 KB used of 1.0 KB');
	});
});

describe('memory holders', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-quota-'));
	const opened = createDb({ path: ':memory:' });
	const now = Date.now();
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
			now: () => now,
		},
	});
	afterAll(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test('names app workloads by project, biggest first', () => {
		for (const [id, name] of [
			['prj_a', 'Alpha'],
			['prj_b', 'Beta'],
		] as const)
			opened.sqlite.run(
				`INSERT INTO projects (id, org_id, slug, name, runtime, created_by, created_at, updated_at) VALUES (?, 'org_1', ?, ?, 'process', 'user_1', ?, ?)`,
				[id, id, name, now, now],
			);
		const insert = (id: string, project: string, memoryMb: number) =>
			opened.sqlite.run(
				`INSERT INTO workloads (id, org_id, project_id, deployment_id, runtime, spec_json, memory_mb, created_at, updated_at)
				 VALUES (?, 'org_1', ?, 'dep_x', 'process', '{}', ?, ?, ?)`,
				[id, project, memoryMb, now, now],
			);
		insert('wl_1', 'prj_a', 512);
		insert('wl_3', 'prj_b', 1024);
		expect(core.ctx.quota.memoryHolders('org_1')).toEqual([
			{ name: 'app Beta', memoryMb: 1024 },
			{ name: 'app Alpha', memoryMb: 512 },
		]);
		expect(core.ctx.quota.memoryHolders('org_1', 'prj_a')).toEqual([{ name: 'app Alpha', memoryMb: 512 }]);
	});
});
