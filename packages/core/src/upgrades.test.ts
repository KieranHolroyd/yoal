import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	createUpgradeSnapshotBundle,
	evaluateUpgradePreflight,
	listUpgradeSnapshotBundles,
	markUpgradeSnapshotUnpinned,
	selectRollbackSnapshot,
	type DataDirStatus
} from './upgrade-plan.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-upgrades-'));
const writableDir = (name: string, path: string): DataDirStatus => ({
	name,
	path,
	exists: true,
	writable: true
});
const dirs: DataDirStatus[] = [
	writableDir('data', join(root, 'data')),
	writableDir('objects', join(root, 'objects')),
	writableDir('backups', join(root, 'backups'))
];
for (const dir of dirs) mkdirSync(dir.path, { recursive: true });

afterAll(() => rmSync(root, { recursive: true, force: true }));

function migration(id: string, sql = 'CREATE TABLE IF NOT EXISTS x (id TEXT);') {
	return { id, sql };
}

describe('version comparison', () => {
	test('refuses a semver downgrade in the preflight', () => {
		const plan = evaluateUpgradePreflight({
			currentVersion: '1.5.0',
			targetVersion: '1.4.0',
			freeBytes: 10_000_000,
			controlDbBytes: 1,
			dataDirs: dirs,
			backupTarget: { kind: 'local', reachable: true }
		});
		expect(plan.ok).toBe(false);
		expect(plan.versionChange).toBe('downgrade');
		expect(plan.errors.join(' ')).toMatch(/older than the running/);
	});
});

describe('preflight rules', () => {
	const base = {
		currentVersion: '1.0.0',
		targetVersion: '1.1.0',
		controlDbBytes: 1_000,
		freeBytes: 10_000,
		dataDirs: dirs,
		backupTarget: { kind: 'local' as const, reachable: true }
	};

	test('marks destructive migrations and refuses without explicit approval', () => {
		const plan = evaluateUpgradePreflight({
			...base,
			migrations: [migration('0003_drop_old.sql', 'DROP TABLE old;')],
			appliedMigrations: []
		});
		expect(plan.ok).toBe(false);
		expect(plan.migrations.destructive).toBe(true);
		expect(plan.errors.join(' ')).toMatch(/Destructive migration 0003_drop_old\.sql \(DROP TABLE on line 1\)/);
		expect(plan.errors.join(' ')).toMatch(/Settings → Updates → Review and approve.*yoal-update-self --allow-destructive/);

		// Approving by id covers exactly the named migrations.
		const byId = (approved: string[]) =>
			evaluateUpgradePreflight({
				...base,
				migrations: [migration('0003_drop_old.sql', 'DROP TABLE old;'), migration('0004_drop_more.sql', 'ALTER TABLE t DROP COLUMN c;')],
				appliedMigrations: [],
				approvedDestructiveMigrations: approved
			});
		expect(byId(['0003_drop_old.sql']).errors.join(' ')).toMatch(/Destructive migration 0004_drop_more\.sql \(DROP COLUMN on line 1\)/);
		expect(byId(['0003_drop_old.sql', '0004_drop_more.sql']).ok).toBe(true);

		const approved = evaluateUpgradePreflight({
			...base,
			migrations: [migration('0003_drop_old.sql', 'DROP TABLE old;')],
			appliedMigrations: [],
			allowDestructiveMigrations: true
		});
		expect(approved.ok).toBe(true);
		expect(approved.warnings.join(' ')).toMatch(/explicitly approved/);
	});

	test('refuses a target that predates the applied schema', () => {
		const plan = evaluateUpgradePreflight({
			...base,
			migrations: [migration('0001_init.sql')],
			appliedMigrations: ['0001_init.sql', '0002_newer.sql']
		});
		expect(plan.ok).toBe(false);
		expect(plan.migrations.unknownApplied).toEqual(['0002_newer.sql']);
		expect(plan.errors.join(' ')).toMatch(/predates the current schema/);
	});
});

describe('snapshot bundles', () => {
	function makeDb(path: string, value: string): void {
		mkdirSync(dirname(path), { recursive: true });
		const db = new Database(path, { create: true });
		db.run('CREATE TABLE IF NOT EXISTS notes (body TEXT)');
		db.run('DELETE FROM notes');
		db.run('INSERT INTO notes (body) VALUES (?)', [value]);
		db.close();
	}

	test('creates a sealed bundle with the control DB, env/APP_KEY and a manifest', () => {
		const backups = join(root, 'bundles-1');
		const data = join(root, 'data-1');
		const etc = join(root, 'etc-1');
		mkdirSync(data, { recursive: true });
		mkdirSync(etc, { recursive: true });
		makeDb(join(data, 'yoal.db'), 'before');
		writeFileSync(join(etc, 'yoal.env'), 'BETTER_AUTH_SECRET=abc\n', { mode: 0o600 });
		writeFileSync(join(etc, 'master.key'), 'app-key\n', { mode: 0o400 });
		writeFileSync(join(data, 'platform-settings.json'), '{"smtp":true}\n', { mode: 0o600 });

		const bundle = createUpgradeSnapshotBundle({
			backupsDir: backups,
			dbPath: join(data, 'yoal.db'),
			dataDir: data,
			envDir: etc,
			fromVersion: '1.0.0',
			targetVersion: '1.1.0',
			migrations: ['0002_add.sql'],
			agentVersion: '0.2.0',
			desiredStateVersion: 42,
			now: Date.parse('2026-01-02T03:04:05Z')
		});

		expect(existsSync(bundle.controlDb!)).toBe(true);
		expect(statSync(bundle.dir).mode & 0o777).toBe(0o700);
		expect(statSync(join(bundle.dir, 'db', 'control.db')).mode & 0o777).toBe(0o600);
		expect(statSync(join(bundle.dir, 'config', 'master.key')).mode & 0o777).toBe(0o400);
		const manifest = JSON.parse(readFileSync(join(bundle.dir, 'manifest.json'), 'utf8'));
		expect(manifest).toMatchObject({
			format: 1,
			kind: 'pre-update',
			fromVersion: '1.0.0',
			targetVersion: '1.1.0',
			pinned: true,
			sealed: 'root-only',
			controlDb: 'db/control.db',
			versions: { agent: '0.2.0', desiredState: 42 }
		});
		expect(manifest.files.some((file: { path: string }) => file.path === 'config/yoal.env')).toBe(true);

		const restored = new Database(bundle.controlDb!);
		expect(restored.query<{ body: string }, []>('SELECT body FROM notes').get()?.body).toBe('before');
		restored.close();
	});

	test('rollback selection prefers the newest pinned bundle with a control DB', () => {
		const backups = join(root, 'bundles-4');
		const dbPath = join(root, 'data-4', 'yoal.db');
		makeDb(dbPath, 'x');
		const old = createUpgradeSnapshotBundle({
			backupsDir: backups,
			dbPath,
			targetVersion: '1.0.0',
			pinned: true,
			retain: 10,
			now: Date.parse('2026-04-01T00:00:00Z')
		});
		const recent = createUpgradeSnapshotBundle({
			backupsDir: backups,
			dbPath,
			targetVersion: '1.1.0',
			pinned: false,
			retain: 10,
			now: Date.parse('2026-04-02T00:00:00Z')
		});
		const bundles = listUpgradeSnapshotBundles(backups);
		expect(selectRollbackSnapshot(bundles)?.dir).toBe(old.dir);
		markUpgradeSnapshotUnpinned(old.dir);
		expect(selectRollbackSnapshot(listUpgradeSnapshotBundles(backups))?.dir).toBe(recent.dir);
	});
});
