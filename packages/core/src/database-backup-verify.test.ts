import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';
import { VERIFY_TIMEOUT_MS, firstVerifyAt, scratchName, verifyProgress } from './database-backup-verify.ts';

describe('verifyProgress (D414)', () => {
	const base = { now: 10_000, startedAt: 0, restored: true, metrics: true, sourceTableCount: 3 };
	const scratch = { status: 'running' as const, pendingRestoreId: null, message: null, statsAt: 5_000, deletedAt: null, tableCount: 3 };

	test('waits for the restore, the start and the sanity query', () => {
		expect(verifyProgress({ ...base, scratch: { ...scratch, pendingRestoreId: 'bkp_1' } }).state).toBe('waiting');
		expect(verifyProgress({ ...base, scratch: { ...scratch, status: 'pending' } }).state).toBe('waiting');
		expect(verifyProgress({ ...base, scratch: { ...scratch, statsAt: null } }).state).toBe('waiting');
	});

	test('passes with tables, or without metrics once running', () => {
		expect(verifyProgress({ ...base, scratch })).toEqual({ state: 'ok', note: 'The restore finished and the sanity query saw 3 tables.' });
		expect(verifyProgress({ ...base, metrics: false, scratch: { ...scratch, statsAt: null } }).state).toBe('ok');
	});

	test('fails on a failed restore, an empty copy, a removed copy or the timeout', () => {
		expect(verifyProgress({ ...base, restored: false, scratch: { ...scratch, message: 'Restore failed: bad dump' } })).toEqual({
			state: 'failed',
			error: 'Restore failed: bad dump',
		});
		expect(verifyProgress({ ...base, scratch: { ...scratch, tableCount: 0 } }).state).toBe('failed');
		expect(verifyProgress({ ...base, scratch: null }).state).toBe('failed');
		const late = { ...base, now: VERIFY_TIMEOUT_MS + 1 };
		expect(verifyProgress({ ...late, scratch: { ...scratch, pendingRestoreId: 'bkp_1' } }).state).toBe('failed');
		expect(verifyProgress({ ...late, scratch: { ...scratch, statsAt: null } })).toEqual({
			state: 'failed',
			error: 'The sanity query never answered on the restored copy.',
		});
	});

	test('names and first runs', () => {
		expect(scratchName('orders', 40, 'ab12')).toBe('orders-verify-ab12');
		expect(scratchName('a-very-long-database-name-that-is-long', 32, 'ab12').length).toBeLessThanOrEqual(32);
		const first = firstVerifyAt('db_1', 0, 7);
		expect(first).toBeGreaterThanOrEqual(0);
		expect(first).toBeLessThan(7 * 86_400_000);
	});
});

describe('scheduled verification end to end (D414)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-backup-verify-'));
	const opened = createDb({ path: ':memory:' });
	const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
	let clock = Date.parse('2026-12-01T10:00:00Z');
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
	const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
	let nodeId = '';
	afterAll(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const row = (id: string) => opened.sqlite.query<Record<string, unknown>, [string]>('SELECT * FROM databases WHERE id = ?').get(id)!;

	async function backup(name: string): Promise<string> {
		const queued = core.databases.createBackup(owner, name);
		const task = (await core.databases.backupTasksForNode(nodeId)).find((item) => item.id === queued.id)!;
		core.databases.applyBackupResults(nodeId, [
			{ taskId: queued.id, action: 'backup', databaseId: task.databaseId, backupId: null, status: 'ok', sizeBytes: 10 },
		]);
		clock += 60_000;
		return queued.id;
	}

	test('restores into a scratch copy, checks it, purges it and records the pass', async () => {
		nodeId = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' }).nodeId;
		const source = core.databases.create(owner, { name: 'orders', memoryMb: 128 });
		core.databases.applyHeartbeat(nodeId, [{ id: source.id, status: 'running', restarts: 0 }]);
		await core.databases.ingestTelemetry(nodeId, [], [{ databaseId: source.id, at: new Date(clock).toISOString(), tables: [{ name: 'orders' } as never] }]);
		await backup('orders');

		// The first tick schedules the first run inside the interval; "verify now" brings it forward.
		core.backupVerify.tick();
		expect(row(source.id).next_verify_at).not.toBeNull();
		core.backupVerify.verifyNow(owner, 'orders');
		expect(core.backupVerify.tick().started).toBe(1);
		const scratchId = row(source.id).verify_scratch_id as string;
		expect(scratchId).toBeTruthy();
		const scratch = row(scratchId);
		expect(scratch.verify_source_id).toBe(source.id);
		expect(String(scratch.name)).toStartWith('orders-verify-');

		// Nothing happens until the node reports the restore.
		expect(core.backupVerify.tick().finished).toBe(0);
		const task = (await core.databases.backupTasksForNode(nodeId)).find((item) => item.id === `restore:${scratchId}`)!;
		core.databases.applyBackupResults(nodeId, [
			{ taskId: task.id, action: 'restore', databaseId: scratchId, backupId: row(source.id).verify_backup_id as string, status: 'ok' },
		]);
		// The scratch copy never takes backups of its own.
		expect(row(scratchId).backup_enabled).toBe(0);
		core.databases.applyHeartbeat(nodeId, [
			{ id: source.id, status: 'running', restarts: 0 },
			{ id: scratchId, status: 'running', restarts: 0 },
		]);
		clock += 60_000;
		expect(core.backupVerify.tick().finished).toBe(0);
		// The sanity query: the agent's table sample on the restored copy.
		await core.databases.ingestTelemetry(nodeId, [], [{ databaseId: scratchId, at: new Date(clock).toISOString(), tables: [{ name: 'orders' } as never] }]);
		expect(core.backupVerify.tick().finished).toBe(1);

		const after = row(source.id);
		expect(after.last_verify_status).toBe('ok');
		expect(after.last_verified_at).toBe(clock);
		expect(after.verify_scratch_id).toBeNull();
		expect(after.next_verify_at).toBe(clock + 7 * 86_400_000);
		expect(row(scratchId).deleted_at).not.toBeNull();
		expect(row(scratchId).purge_requested_at).not.toBeNull();
		expect(core.databases.get(owner, 'orders').backup.verify?.lastStatus).toBe('ok');
	});

	test('a failed restore is recorded and notified; interval 0 turns it off', async () => {
		core.backupVerify.verifyNow(owner, 'orders');
		core.backupVerify.tick();
		const source = core.databases.get(owner, 'orders');
		const scratchId = row(source.id).verify_scratch_id as string;
		const task = (await core.databases.backupTasksForNode(nodeId)).find((item) => item.id === `restore:${scratchId}`)!;
		core.databases.applyBackupResults(nodeId, [
			{ taskId: task.id, action: 'restore', databaseId: scratchId, backupId: row(source.id).verify_backup_id as string, status: 'failed', error: 'pg_restore: bad archive' },
		]);
		expect(core.backupVerify.tick().finished).toBe(1);
		const after = row(source.id);
		expect(after.last_verify_status).toBe('failed');
		expect(String(after.last_verify_error)).toContain('bad archive');
		const notes = opened.sqlite.query<{ topic: string; title: string }, []>("SELECT topic, title FROM notifications WHERE topic = 'backup.failed'").all();
		expect(notes.some((note) => note.title.includes('orders'))).toBe(true);

		core.databases.setBackupPolicy(owner, 'orders', { verifyIntervalDays: 0 });
		core.backupVerify.verifyNow(owner, 'orders');
		expect(core.backupVerify.tick().started).toBe(0);
	});

	test('a policy patch changes only the fields it names', () => {
		core.databases.setBackupPolicy(owner, 'orders', { enabled: false, schedule: '30 1 * * 1', retentionDays: 14 });
		core.databases.setBackupPolicy(owner, 'orders', { retentionDays: 30 });
		const after = row(core.databases.get(owner, 'orders').id);
		expect(after.backup_enabled).toBe(0);
		expect(after.backup_schedule).toBe('30 1 * * 1');
		expect(after.backup_retention_days).toBe(30);
		expect(after.verify_interval_days).toBe(0);
		expect(() => core.databases.setBackupPolicy(owner, 'orders', {})).toThrow('Nothing to update.');
	});
});
