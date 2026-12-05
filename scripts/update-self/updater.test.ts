import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
	CONTROL_PLANE,
	LITESTREAM,
	STANDBY,
	STUDIO,
	type Host,
	type HookOutcome,
	type Layout,
	type PublishedRelease,
	type SocketTarget,
	type UpdateState,
	ApprovalRequiredError,
	Updater,
	acquireLock,
	assembleRelease,
	layoutFromEnv,
	readLink,
	readMeta,
	setLink,
	unitReleasePaths,
	verifyRelease,
} from './updater.ts';
import { prepareScratch } from '../release/canary.ts';
import { sha256File, signManifest } from './signing.ts';

const OLD = '0'.repeat(40);
const NEW = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);

let root: string;
let layout: Layout;
let host: FakeHost;

/** Writes a release tree the way fetchSource + build would. */
function writeRepo(repoDir: string, migrations: string[]): void {
	mkdirSync(join(repoDir, 'apps', 'control-plane', 'build'), { recursive: true });
	mkdirSync(join(repoDir, 'apps', 'agent', 'dist'), { recursive: true });
	mkdirSync(join(repoDir, 'packages', 'db', 'migrations'), { recursive: true });
	writeFileSync(join(repoDir, 'apps', 'control-plane', 'package.json'), '{"version":"0.2.0"}');
	writeFileSync(join(repoDir, 'apps', 'control-plane', 'build', 'index.js'), '// app');
	writeFileSync(join(repoDir, 'apps', 'agent', 'dist', 'yoal-agent'), '#!/bin/sh');
	for (const id of migrations)
		writeFileSync(join(repoDir, 'packages', 'db', 'migrations', id), `CREATE TABLE IF NOT EXISTS t_${id.split('_')[0]} (x);`);
}

function makeRelease(name: string, commit: string, migrations = ['0001_init.sql'], version = '0.1.0'): string {
	const release = join(layout.releasesDir, name);
	writeRepo(join(release, 'repo'), migrations);
	assembleRelease(release, layout.bunBin);
	writeFileSync(join(release, 'meta.json'), JSON.stringify({ commit, version, ref: 'main', repo: 'owner/yoal' }));
	return release;
}

/** What the control plane does on boot: apply the migrations its release ships. */
function applyMigrations(release: string): void {
	const db = new Database(layout.dbPath);
	db.run('CREATE TABLE IF NOT EXISTS yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
	for (const id of readdirSync(join(release, 'repo', 'packages', 'db', 'migrations')))
		db.run('INSERT OR IGNORE INTO yoal_migrations VALUES (?, ?)', [id, Date.now()]);
	db.close();
}

function migrationsInDb(): string[] {
	const db = new Database(layout.dbPath, { readonly: true });
	const rows = db.query<{ id: string }, []>('SELECT id FROM yoal_migrations ORDER BY id').all();
	db.close();
	return rows.map((row) => row.id);
}

function notes(): string[] {
	const db = new Database(layout.dbPath, { readonly: true });
	const rows = db.query<{ body: string }, []>('SELECT body FROM notes ORDER BY rowid').all();
	db.close();
	return rows.map((row) => row.body);
}

function writeNote(body: string): void {
	const db = new Database(layout.dbPath);
	db.run('INSERT INTO notes (body) VALUES (?)', [body]);
	db.close();
}

function state(): UpdateState {
	return JSON.parse(readFileSync(layout.stateFile, 'utf8'));
}

class FakeHost implements Host {
	logs: string[] = [];
	calls: string[] = [];
	active = new Map<string, boolean>([
		[CONTROL_PLANE, true],
		[LITESTREAM, true],
	]);
	commit = NEW;
	/** Contents of VERSION at the resolved commit. */
	version = '0.2.0\n';
	phases: string[] = [];
	/** Migrations shipped by the next fetched source. */
	migrations = ['0001_init.sql'];
	buildFails = false;
	canaryFails = false;
	/** Release basenames that never become healthy when running. */
	unhealthy = new Set<string>();
	readyzFails = false;
	backupUnreachable = false;
	/** Release basename -> true when it is the commit currently fetched. */
	running: string | null = null;
	publicUp = false;
	canaryDbSeen = false;
	/** Directories under the canary scratch dir that existed when it was chowned to yoal. */
	canaryChowned: string[] = [];
	critical = 0;
	clock = Date.parse('2026-11-03T12:00:00Z');

	log = (text: string) => void this.logs.push(text);
	warn = (text: string) => void this.logs.push(`WARN ${text}`);
	now = () => new Date((this.clock += 1000));
	sleep = async () => {};
	resolveCommit: Host['resolveCommit'] = async () => this.commit;
	readVersionFile = async () => this.version;
	phase = (phase: string) => void this.phases.push(phase);
	fetchSource = async (_repo: string, _commit: string, dest: string) => writeRepo(dest, this.migrations);
	build = async () => {
		this.calls.push('build');
		if (this.buildFails) throw new Error('bun install failed');
	};
	/** Release hooks: `verdict` (default), `error` (crash/timeout), or `absent` (pre-hook release). */
	hookMode: 'verdict' | 'error' | 'absent' = 'verdict';
	/** Reason the next failing canary reports (overridable to simulate updater-caused failures). */
	canaryReason = 'migration 0003 failed';
	/** The release-owned canary hook: the real prepareScratch, with chown recorded instead of run. */
	/** What the release's `protocol` hook advertises (default: a release from before `converge`). */
	hooks = ['canary'];
	/** `converge` hook outcome for releases that advertise it. */
	convergeMode: 'ok' | 'error' = 'ok';
	legacySetups = 0;
	legacyHostSetup = async () => void this.legacySetups++;
	releaseHook = async (release: string, hook: string, args: string[]): Promise<HookOutcome> => {
		if (this.hookMode === 'absent') return { kind: 'absent' };
		if (hook === 'protocol') return { kind: 'verdict', verdict: { protocol: 1, ok: true, step: 'protocol', hooks: this.hooks } };
		if (hook === 'prepare' || hook === 'converge' || hook === 'sync') {
			const mode = args.includes('--mode') ? ` ${args[args.indexOf('--mode') + 1]}` : '';
			this.calls.push(`hook ${hook} ${basename(release)}${mode}`);
			if ((hook === 'converge' || hook === 'sync') && this.convergeMode === 'error')
				return { kind: 'error', reason: `${hook} hook exited 70 without a verdict` };
			return { kind: 'verdict', verdict: { protocol: 1, ok: true, step: hook, changed: ['helper'], warnings: [] } };
		}
		this.calls.push(`hook ${hook}`);
		if (this.hookMode === 'error') return { kind: 'error', reason: 'canary hook timed out after 240s' };
		const scratch = args[args.indexOf('--scratch') + 1]!;
		const dbPath = args[args.indexOf('--db') + 1]!;
		prepareScratch({ scratch, dbPath }, (cmd) => {
			if (cmd[0] === 'chown') this.chownToYoal(cmd[cmd.length - 1]!);
			return { code: 0, stdout: '', stderr: '' };
		});
		this.canaryDbSeen = existsSync(join(scratch, 'data', 'yoal.db'));
		return this.canaryFails
			? { kind: 'verdict', verdict: { protocol: 1, ok: false, step: 'health', reason: this.canaryReason, detail: 'journal…' } }
			: { kind: 'verdict', verdict: { protocol: 1, ok: true, step: 'stability' } };
	};
	canary = async (_release: string, scratch: string) => {
		this.calls.push('canary');
		this.canaryDbSeen = existsSync(join(scratch, 'data', 'yoal.db'));
		if (this.canaryFails) throw new Error(`${this.canaryReason}\nstack…`);
	};
	start = async (unit: string) => {
		this.calls.push(`start ${unit}`);
		this.active.set(unit, true);
		if (unit === CONTROL_PLANE) {
			const release = readLink(layout.currentLink)!;
			this.running = basename(release);
			applyMigrations(release);
		}
	};
	stop = async (unit: string) => {
		this.calls.push(`stop ${unit}`);
		this.active.set(unit, false);
		if (unit === CONTROL_PLANE) this.running = null;
	};
	restart = async (unit: string) => {
		await this.stop(unit);
		await this.start(unit);
	};
	tryRestart = async (unit: string) => {
		this.calls.push(`try-restart ${unit}`);
		if (this.active.get(unit)) await this.restart(unit);
	};
	isActive = async (unit: string) => this.active.get(unit) ?? false;
	restartCount = async () => 0;
	ensureHelper = (_release: string) => void this.calls.push('ensure-helper');
	/** Release basename whose Caddy upgrade fails (simulates a bad binary or a failed restart). */
	caddyFailsFor: string | null = null;
	ensureCaddy = (release: string) => {
		this.calls.push(`ensure-caddy ${basename(release)}`);
		if (this.caddyFailsFor === basename(release)) throw new Error('caddy did not restart');
		return true;
	};
	controlPlaneHealthy = async () =>
		Boolean(this.active.get(CONTROL_PLANE) && this.running && !this.unhealthy.has(this.running));
	readyz = async () => {
		const running = this.running;
		if (this.readyzFails && running?.includes(NEW.slice(0, 12))) return false;
		return Boolean(this.active.get(CONTROL_PLANE) && running && !this.unhealthy.has(running));
	};
	backupTarget = async () => ({ ok: !this.backupUnreachable, kind: 'local', ...(this.backupUnreachable ? { error: 'connection refused' } : {}) });
	publicHealthy = async () => this.publicUp;
	enrolled = false;
	agentEnrolled = () => this.enrolled;
	chownToYoal = (path: string) => {
		if (!path.includes('update-canary')) return;
		for (const dir of ['data', join('data', 'objects')]) if (existsSync(join(path, dir))) this.canaryChowned.push(dir);
	};
	freeBytes = () => 100 * 1024 ** 3;
	listReleases?: Host['listReleases'];
	latestStableRelease?: Host['latestStableRelease'];
	fetchBytes?: Host['fetchBytes'];
	download?: Host['download'];
	extract?: Host['extract'];
	sha256?: Host['sha256'];
	trustedKeys?: Host['trustedKeys'];
	platform?: Host['platform'];
	updaterIdentity?: Host['updaterIdentity'];
	qualifyUpdater?: Host['qualifyUpdater'];
	enterCritical = () => void this.critical++;
	leaveCritical = () => void this.critical--;
}

let original: string;
let older: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'yoal-update-')));
	layout = layoutFromEnv({
		YOAL_OPT_DIR: join(root, 'opt'),
		YOAL_VAR_DIR: join(root, 'var'),
		YOAL_SYSTEMD_DIR: join(root, 'systemd'),
		YOAL_BUN_BIN: join(root, 'opt', 'runtime', 'bin', 'bun'),
		YOAL_UPDATER_DIR: join(root, 'updater'),
	});
	mkdirSync(join(root, 'systemd'), { recursive: true });
	mkdirSync(join(root, 'var', 'data'), { recursive: true });
	mkdirSync(join(root, 'var', 'data', 'objects'), { recursive: true });
	mkdirSync(join(root, 'var', 'backups'), { recursive: true });
	mkdirSync(join(root, 'opt', 'runtime', 'bin'), { recursive: true });
	writeFileSync(layout.bunBin, '#!/bin/sh');
	writeFileSync(
		layout.controlPlaneUnitFile,
		`[Service]\nWorkingDirectory=${layout.optDir}/current/repo/apps/control-plane\nExecStart=${layout.optDir}/current/runtime/bun ${layout.optDir}/current/repo/apps/control-plane/build/index.js\n`,
	);
	host = new FakeHost();
	older = makeRelease('20260101000000-older', '9'.repeat(40), ['0001_init.sql'], '0.0.9');
	original = makeRelease('v0.1.0-20261001000000', OLD);
	setLink(layout.previousLink, older);
	setLink(layout.currentLink, original);
	const db = new Database(layout.dbPath);
	db.run('CREATE TABLE notes (body TEXT)');
	db.close();
	applyMigrations(original);
	writeNote('before update');
	host.running = basename(original);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('update', () => {
	test('does nothing when VERSION on GitHub is not newer, even at a different commit', async () => {
		host.version = '0.1.0\n';
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'up-to-date', version: '0.1.0', fromVersion: '0.1.0' });
		expect(host.calls).toEqual([]);
	});

	test('never downgrades unless forced', async () => {
		host.version = '0.0.5';
		const updater = new Updater(layout, host);
		expect((await updater.update()).status).toBe('up-to-date');
		expect(host.calls).toEqual([]);
		const forced = await updater.update({ force: true });
		expect(forced).toMatchObject({ status: 'updated', version: '0.0.5', fromVersion: '0.1.0' });
	});

	test('compares by semver precedence, not string order', async () => {
		host.version = '0.10.0';
		writeFileSync(join(original, 'meta.json'), JSON.stringify({ commit: OLD, version: '0.9.0' }));
		expect((await new Updater(layout, host).update()).status).toBe('updated');
	});

	test('a prerelease of the running version is older; its release is newer', async () => {
		writeFileSync(join(original, 'meta.json'), JSON.stringify({ commit: OLD, version: '1.0.0-rc.2' }));
		host.version = '1.0.0-rc.1';
		expect((await new Updater(layout, host).update()).status).toBe('up-to-date');
		host.version = '1.0.0';
		expect((await new Updater(layout, host).update()).status).toBe('updated');
	});

	test('refuses a VERSION that is not semver', async () => {
		host.version = 'latest';
		await expect(new Updater(layout, host).update()).rejects.toThrow(/not a semantic version/);
		expect(host.calls).toEqual([]);
	});

	test('an unversioned current release is always updated', async () => {
		writeFileSync(join(original, 'meta.json'), JSON.stringify({ commit: OLD }));
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'updated', fromVersion: null, version: '0.2.0' });
	});

	test('check reports what update would do without touching anything', async () => {
		const updater = new Updater(layout, host);
		expect(await updater.check()).toMatchObject({
			repo: 'owner/yoal',
			ref: 'main',
			commit: NEW,
			version: '0.2.0',
			fromVersion: '0.1.0',
			available: true,
		});
		host.version = '0.1.0';
		expect((await updater.check()).available).toBe(false);
		expect(host.calls).toEqual([]);
	});

	test('swaps in the new release, keeps the old one as previous, prunes the rest', async () => {
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('updated');
		const current = readLink(layout.currentLink)!;
		expect(basename(current)).toBe('20261103120001-aaaaaaaaaaaa');
		expect(readLink(layout.previousLink)).toBe(original);
		expect(readdirSync(layout.releasesDir).sort()).toEqual([basename(current), basename(original)].sort());
		expect(host.canaryDbSeen).toBe(true);
		// The canary runs as yoal: its writable dirs must exist before the recursive chown.
		expect(host.canaryChowned).toEqual(['data', join('data', 'objects')]);
		expect(host.running).toBe(basename(current));
		expect(host.calls).toContain(`ensure-caddy ${basename(current)}`);
		expect(JSON.parse(readFileSync(join(current, 'meta.json'), 'utf8'))).toMatchObject({
			commit: NEW,
			version: '0.2.0',
			status: 'active',
		});
		expect(result).toMatchObject({ version: '0.2.0', fromVersion: '0.1.0' });
		expect(host.phases).toEqual(['checking', 'checking', 'building', 'canary', 'swapping', 'verifying']);
		const last = state().lastSwitch!;
		expect(last).toMatchObject({ kind: 'update', from: original, to: current });
		expect(existsSync(last.snapshot!)).toBe(true);
		expect(host.critical).toBe(0);
	});

	test('an active studio follows the agent onto the new binary; a stopped one stays stopped', async () => {
		host.enrolled = true;
		host.active.set(STUDIO, true);
		const updater = new Updater(layout, host);
		await updater.update({ withAgent: true });
		const agentRestart = host.calls.lastIndexOf('start yoal-agent.service');
		expect(agentRestart).toBeGreaterThanOrEqual(0);
		expect(host.calls.indexOf(`try-restart ${STUDIO}`)).toBeGreaterThan(agentRestart);
		expect(host.calls.slice(agentRestart)).toContain(`start ${STUDIO}`);

		// A rollback stops it: the restored agent may predate `yoal-agent studio`.
		host.calls = [];
		await updater.rollback({ withAgent: true });
		expect(host.calls).toContain(`stop ${STUDIO}`);
		expect(host.calls).not.toContain(`start ${STUDIO}`);
		expect(host.active.get(STUDIO)).toBe(false);
	});

	test('a stopped studio is never started by an update', async () => {
		host.enrolled = true;
		await new Updater(layout, host).update({ withAgent: true });
		expect(host.calls).toContain(`try-restart ${STUDIO}`);
		expect(host.calls).not.toContain(`start ${STUDIO}`);
	});

	test('a failed Caddy upgrade reverts the release and keeps the old one serving', async () => {
		host.caddyFailsFor = '20261103120001-aaaaaaaaaaaa';
		await expect(new Updater(layout, host).update()).rejects.toThrow(/caddy did not restart/);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(host.running).toBe(basename(original));
	});

	test('a second update drops the oldest release and keeps the last N snapshots', async () => {
		const updater = new Updater(layout, host);
		await updater.update();
		const first = readLink(layout.currentLink)!;
		const firstSnapshot = state().lastSwitch!.snapshot!;
		host.commit = NEWER;
		host.version = '0.3.0';
		await updater.update();
		expect(readLink(layout.previousLink)).toBe(first);
		expect(existsSync(original)).toBe(false);
		// Pre-update bundles are retained (pinned until the next success, then the last N).
		expect(existsSync(firstSnapshot)).toBe(true);
		const bundles = readdirSync(layout.backupsDir).filter((entry) => entry.startsWith('upgrade-'));
		expect(bundles).toHaveLength(2);
		expect(bundles).toContain(basename(dirname(dirname(state().lastSwitch!.snapshot!))));
	});

	test('a build failure never touches the running release', async () => {
		host.buildFails = true;
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('build-failed');
		expect(host.calls).toEqual(['build']);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readLink(layout.previousLink)).toBe(older);
		expect(readdirSync(layout.releasesDir).some((e) => e.startsWith('.staging-'))).toBe(false);
		// Transient (network, disk) failures are not remembered.
		expect(existsSync(layout.stateFile)).toBe(false);
	});

	test('a canary failure discards the release and remembers the commit', async () => {
		host.canaryFails = true;
		const updater = new Updater(layout, host);
		const result = await updater.update();
		expect(result.status).toBe('canary-failed');
		expect(host.calls).not.toContain(`stop ${CONTROL_PLANE}`);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readdirSync(layout.releasesDir).sort()).toEqual([basename(older), basename(original)].sort());
		expect(state().failedCommits[NEW]?.reason).toBe('canary: migration 0003 failed');

		expect((await updater.update()).status).toBe('skipped');
		host.canaryFails = false;
		expect((await updater.update({ force: true })).status).toBe('updated');
	});

	test('a release whose /readyz never becomes ready is rolled back', async () => {
		host.readyzFails = true;
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(result.status === 'rolled-back' ? result.reason : '').toMatch(/readyz/);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(host.running).toBe(basename(original));
	});

	test('refuses to start when the backup target is unreachable', async () => {
		host.backupUnreachable = true;
		await expect(new Updater(layout, host).update()).rejects.toThrow(
			/backup target \(local\) is unreachable/
		);
		expect(host.calls).toEqual([]);
		expect(readLink(layout.currentLink)).toBe(original);
	});

	test('refuses a destructive migration before the canary or the swap', async () => {
		host.migrations = ['0001_init.sql', '0003_drop.sql'];
		// Make the fetched release ship a destructive migration body.
		const originalFetch = host.fetchSource;
		host.fetchSource = async (repo, commit, dest) => {
			await originalFetch(repo, commit, dest);
			mkdirSync(join(dest, 'packages', 'db', 'migrations'), { recursive: true });
			writeFileSync(join(dest, 'packages', 'db', 'migrations', '0003_drop.sql'), 'DROP TABLE notes;');
		};
		await expect(new Updater(layout, host).update()).rejects.toThrow(/Destructive migration 0003_drop\.sql/);
		expect(host.calls).not.toContain('canary');
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readdirSync(layout.releasesDir).some((entry) => entry.startsWith('202611031200'))).toBe(false);
	});

	test('a refusal carries the SQL to review; an approval counts only for that exact SQL', async () => {
		host.migrations = ['0001_init.sql', '0003_drop.sql'];
		const sql = 'DROP TABLE notes;';
		const originalFetch = host.fetchSource;
		host.fetchSource = async (repo, commit, dest) => {
			await originalFetch(repo, commit, dest);
			mkdirSync(join(dest, 'packages', 'db', 'migrations'), { recursive: true });
			writeFileSync(join(dest, 'packages', 'db', 'migrations', '0003_drop.sql'), sql);
		};
		const refused = await new Updater(layout, host).update().catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ApprovalRequiredError);
		const sha256 = createHash('sha256').update(sql).digest('hex');
		expect((refused as ApprovalRequiredError).approval).toEqual({
			version: '0.2.0',
			migrations: [{ id: '0003_drop.sql', sha256, statements: [{ line: 1, statement: 'DROP TABLE' }], sql, truncated: false }],
		});
		expect((refused as Error).message).toMatch(/Review and approve/);

		// A hash for different SQL approves nothing.
		await expect(
			new Updater(layout, host).update({ approvedMigrations: [{ id: '0003_drop.sql', sha256: 'a'.repeat(64) }] }),
		).rejects.toThrow(ApprovalRequiredError);
		const canaryRan = () => host.calls.some((call) => call.startsWith('hook canary'));
		expect(canaryRan()).toBe(false);

		// The reviewed SQL gets past the preflight to the canary.
		await new Updater(layout, host).update({ approvedMigrations: [{ id: '0003_drop.sql', sha256 }] }).catch(() => null);
		expect(canaryRan()).toBe(true);
	});

	test('plan returns the same preflight rules without changing anything', async () => {
		const planned = await new Updater(layout, host).plan();
		expect(planned.check).toMatchObject({ version: '0.2.0', fromVersion: '0.1.0' });
		expect(planned.preflight.ok).toBe(true);
		expect(host.calls).toEqual([]);
	});

	test('an unhealthy release is rolled back with its database changes undone', async () => {
		host.migrations = ['0001_init.sql', '0003_new.sql'];
		host.unhealthy.add('20261103120001-aaaaaaaaaaaa');
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(host.phases).toContain('rolling-back');
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readLink(layout.previousLink)).toBe(older);
		expect(host.running).toBe(basename(original));
		// The new release applied 0003 on boot; the snapshot restore removed it again.
		expect(migrationsInDb()).toEqual(['0001_init.sql']);
		expect(notes()).toEqual(['before update']);
		expect(host.calls).toContain(`stop ${LITESTREAM}`);
		expect(host.active.get(LITESTREAM)).toBe(true);
		expect(existsSync(join(layout.releasesDir, '20261103120001-aaaaaaaaaaaa'))).toBe(false);
		expect(state().failedCommits[NEW]).toBeDefined();
		expect(state().inProgress).toBeUndefined();
	});

	test('the public URL gates the swap only if it was healthy before', async () => {
		host.publicUp = true;
		const publicHealthy = host.publicHealthy;
		let calls = 0;
		host.publicHealthy = async () => (calls++ === 0 ? publicHealthy() : false);
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'rolled-back', reason: 'public platform URL stopped answering' });
		expect(readLink(layout.currentLink)).toBe(original);
	});

	test('dry run changes nothing', async () => {
		const result = await new Updater(layout, host).update({ dryRun: true });
		expect(result.status).toBe('dry-run');
		expect(host.calls).toEqual([]);
		expect(readdirSync(layout.releasesDir).length).toBe(2);
	});
});

describe('rollback', () => {
	test('swaps current and previous; running it again swaps back', async () => {
		const updater = new Updater(layout, host);
		await updater.update();
		const updated = readLink(layout.currentLink)!;
		expect((await updater.rollback()).status).toBe('rolled-back');
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readLink(layout.previousLink)).toBe(updated);
		expect(host.running).toBe(basename(original));
		expect(host.calls).toContain(`ensure-caddy ${basename(original)}`);
		expect((await updater.rollback()).status).toBe('rolled-back');
		expect(readLink(layout.currentLink)).toBe(updated);
		expect(readLink(layout.previousLink)).toBe(original);
	});

	test('refuses when the schema moved on, unless told how to handle the database', async () => {
		host.migrations = ['0001_init.sql', '0003_new.sql'];
		const updater = new Updater(layout, host);
		await updater.update();
		const updated = readLink(layout.currentLink)!;
		writeNote('after update');

		await expect(updater.rollback()).rejects.toThrow(/0003_new\.sql/);
		expect(readLink(layout.currentLink)).toBe(updated);

		const result = await updater.rollback({ restoreDb: true });
		expect(result).toMatchObject({ status: 'rolled-back', restoredDb: true });
		expect(migrationsInDb()).toEqual(['0001_init.sql']);
		expect(notes()).toEqual(['before update']);

		// The rollback itself is reversible, including the database it replaced.
		await updater.rollback({ restoreDb: true });
		expect(readLink(layout.currentLink)).toBe(updated);
		expect(migrationsInDb()).toEqual(['0001_init.sql', '0003_new.sql']);
		expect(notes()).toEqual(['before update', 'after update']);
	});

	test('--keep-db runs the old code against the newer schema', async () => {
		host.migrations = ['0001_init.sql', '0003_new.sql'];
		const updater = new Updater(layout, host);
		await updater.update();
		const result = await updater.rollback({ keepDb: true });
		expect(result).toMatchObject({ status: 'rolled-back', restoredDb: false });
		expect(migrationsInDb()).toEqual(['0001_init.sql', '0003_new.sql']);
	});

	test('stays on the current release if the previous one is unhealthy', async () => {
		const updater = new Updater(layout, host);
		await updater.update();
		const updated = readLink(layout.currentLink)!;
		host.unhealthy.add(basename(original));
		const result = await updater.rollback();
		expect(result).toMatchObject({ status: 'reverted', recovered: true });
		expect(readLink(layout.currentLink)).toBe(updated);
		expect(readLink(layout.previousLink)).toBe(original);
		expect(host.running).toBe(basename(updated));
	});
});

describe('interrupted switches', () => {
	function interruptAfterSwap(): string {
		const release = makeRelease('20261103000000-cccccccccccc', NEW, ['0001_init.sql', '0003_new.sql'], '0.2.0');
		mkdirSync(layout.backupsDir, { recursive: true });
		const snapshot = join(layout.backupsDir, 'pre-update-x.db');
		writeFileSync(snapshot, readFileSync(layout.dbPath));
		const sw = { kind: 'update', from: original, to: release, previousBefore: older, snapshot, commit: NEW, withAgent: false, at: 'then' };
		writeFileSync(layout.stateFile, JSON.stringify({ inProgress: sw, failedCommits: {} }));
		setLink(layout.previousLink, original);
		setLink(layout.currentLink, release);
		host.active.set(CONTROL_PLANE, false);
		host.running = null;
		return release;
	}

	test('keeps the new release if it turns out healthy', async () => {
		const release = interruptAfterSwap();
		host.commit = NEW;
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('up-to-date');
		expect(readLink(layout.currentLink)).toBe(release);
		expect(state().inProgress).toBeUndefined();
		expect(state().lastSwitch?.to).toBe(release);
	});

	test('reverts if the new release is unhealthy', async () => {
		const release = interruptAfterSwap();
		host.unhealthy.add(basename(release));
		host.commit = NEW;
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('skipped');
		expect(readLink(layout.currentLink)).toBe(original);
		expect(readLink(layout.previousLink)).toBe(older);
		expect(migrationsInDb()).toEqual(['0001_init.sql']);
	});
});

describe('helpers', () => {
	test('unitReleasePaths picks paths below current/ from ExecStart and WorkingDirectory', () => {
		const unit = '[Service]\nWorkingDirectory=/opt/yoal/current/repo/apps/control-plane\nExecStart=-/opt/yoal/current/runtime/bun /opt/yoal/current/repo/apps/control-plane/build/index.js --flag\nExecStartPost=/usr/bin/chmod 0660 /run/x\n';
		expect(unitReleasePaths(unit, '/opt/yoal').sort()).toEqual(
			['repo/apps/control-plane', 'repo/apps/control-plane/build/index.js', 'runtime/bun'].sort(),
		);
	});

	test('assembleRelease ships the CLI bundle when the build produced one', () => {
		const release = join(root, 'cli-release');
		mkdirSync(join(release, 'repo', 'apps', 'cli', 'dist'), { recursive: true });
		writeFileSync(join(release, 'repo', 'apps', 'cli', 'dist', 'yoal.js'), '// cli');
		assembleRelease(release, layout.bunBin);
		expect(readFileSync(join(release, 'cli', 'yoal.js'), 'utf8')).toBe('// cli');

		const bare = join(root, 'bare-release');
		mkdirSync(join(bare, 'repo'), { recursive: true });
		assembleRelease(bare, layout.bunBin);
		expect(existsSync(join(bare, 'cli'))).toBe(false);
	});

	test('verifyRelease reports what the installed unit needs but the release lacks', () => {
		const release = makeRelease('x', NEW);
		rmSync(join(release, 'repo', 'apps', 'control-plane', 'build'), { recursive: true });
		expect(verifyRelease(release, layout)).toContain('repo/apps/control-plane/build/index.js');
	});

	test('verifyRelease requires the Caddy binary when the unit executes it', () => {
		writeFileSync(
			layout.caddyUnitFile,
			`[Service]\nExecStart=${layout.optDir}/current/caddy/caddy run --resume\n`
		);
		const release = makeRelease('caddy-required', NEW);
		expect(verifyRelease(release, layout)).toContain('caddy/caddy');
		mkdirSync(join(release, 'caddy'), { recursive: true });
		writeFileSync(join(release, 'caddy', 'caddy'), 'caddy');
		expect(verifyRelease(release, layout)).toEqual([]);
	});

	test('a source build carries the running Caddy into the new release', async () => {
		mkdirSync(join(original, 'caddy'), { recursive: true });
		writeFileSync(join(original, 'caddy', 'caddy'), 'running-caddy');
		writeFileSync(
			layout.caddyUnitFile,
			`[Service]\nExecStart=${layout.optDir}/current/caddy/caddy run --resume\n`
		);
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('updated');
		const current = readLink(layout.currentLink)!;
		expect(readFileSync(join(current, 'caddy', 'caddy'), 'utf8')).toBe('running-caddy');
	});

	test('the lock is exclusive while its owner lives and taken over after it dies', () => {
		const lock = join(root, 'lock');
		writeFileSync(lock, String(process.ppid));
		expect(() => acquireLock(lock)).toThrow(/Another update is running/);
		writeFileSync(lock, '2147483646');
		const release = acquireLock(lock);
		expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
		release();
		expect(existsSync(lock)).toBe(false);
	});
});

// --------------------------------------------------------------- failure attribution

describe('failure attribution', () => {
	test('a hook that gives no verdict is inconclusive: recorded, never skipped', async () => {
		host.hookMode = 'error';
		const updater = new Updater(layout, host);
		const result = await updater.update();
		expect(result).toMatchObject({ status: 'canary-failed', cause: 'inconclusive' });
		expect(state().failedCommits[NEW]).toMatchObject({ cause: 'inconclusive', phase: 'canary' });
		host.hookMode = 'verdict';
		expect((await updater.update()).status).toBe('updated');
	});

	test('two different releases failing the same way blame neither (the updater is suspected)', async () => {
		host.canaryFails = true;
		host.canaryReason = '/readyz: Data directory /var/lib/yoal/update-canary/20261105090503-82c6b19c8fa7/data/objects is not writable.';
		const updater = new Updater(layout, host);
		expect((await updater.update()).status).toBe('canary-failed');
		expect(state().failedCommits[NEW]?.cause).toBe('release');

		host.commit = NEWER;
		host.version = '0.3.0';
		host.canaryReason = '/readyz: Data directory /var/lib/yoal/update-canary/20261105112639-381ee8171ec7/data/objects is not writable.';
		expect(await updater.update()).toMatchObject({ status: 'canary-failed', cause: 'suspect' });
		expect(state().failedCommits[NEW]?.cause).toBe('suspect');
		expect(state().failedCommits[NEWER]?.cause).toBe('suspect');
		expect(host.logs.some((line) => line.includes('points at the updater'))).toBe(true);

		// Once the cause is fixed, the newest release installs without --force.
		host.canaryFails = false;
		expect((await updater.update()).status).toBe('updated');
	});

	test('a verdict recorded by another updater build does not skip the release', async () => {
		writeFileSync(
			layout.stateFile,
			JSON.stringify({ failedCommits: { [NEW]: { at: 'then', release: 'x', reason: 'canary: the new release did not become healthy in isolation' } } }),
		);
		expect((await new Updater(layout, host).update()).status).toBe('updated');
	});

	test('releases without hooks fall back to the built-in canary', async () => {
		host.hookMode = 'absent';
		expect((await new Updater(layout, host).update()).status).toBe('updated');
		expect(host.calls).toContain('canary');
	});
});

// --------------------------------------------------------------- zero-downtime cutover

/** Adds the standby unit and control.sock to the fake host. */
class BlueGreenHost extends FakeHost {
	socket: 'primary' | 'standby' | 'legacy' = 'primary';
	standbyRunning: string | null = null;
	/** The new release answers on its own socket but fails while serving real traffic. */
	failsUnderTraffic = false;
	unitsEnsured = 0;
	socketMoves: string[] = [];

	override start = async (unit: string) => {
		this.calls.push(`start ${unit}`);
		this.active.set(unit, true);
		if (unit === CONTROL_PLANE) {
			const release = readLink(layout.currentLink)!;
			this.running = basename(release);
			applyMigrations(release);
		}
		if (unit === STANDBY) {
			const release = readLink(layout.standbyLink)!;
			this.standbyRunning = basename(release);
			applyMigrations(release);
		}
	};
	override stop = async (unit: string) => {
		this.calls.push(`stop ${unit}`);
		this.active.set(unit, false);
		if (unit === CONTROL_PLANE) this.running = null;
		if (unit === STANDBY) this.standbyRunning = null;
	};
	override restart = async (unit: string) => {
		await this.stop(unit);
		await this.start(unit);
	};
	private serving(target: 'primary' | 'standby'): boolean {
		const name = target === 'primary' ? this.running : this.standbyRunning;
		const unit = target === 'primary' ? CONTROL_PLANE : STANDBY;
		return Boolean(this.active.get(unit) && name && !this.unhealthy.has(name));
	}
	probe = async (target: SocketTarget) => {
		if (target === 'public') {
			if (this.socket === 'standby' && this.failsUnderTraffic) return { ok: false, reason: '/readyz answered 503' };
			return { ok: this.serving(this.socket === 'standby' ? 'standby' : 'primary'), reason: 'down' };
		}
		return { ok: this.serving(target), reason: 'down' };
	};
	pointControlSocket = (target: 'primary' | 'standby') => {
		this.socket = target;
		this.socketMoves.push(target);
	};
	controlSocketTarget = () => this.socket;
	ensureControlPlaneUnits = () => void this.unitsEnsured++;
	override controlPlaneHealthy = async () => (await this.probe('public')).ok;
	override readyz = async () => (await this.probe('public')).ok;
}

describe('zero-downtime cutover', () => {
	let bg: BlueGreenHost;
	beforeEach(() => {
		bg = new BlueGreenHost();
		bg.running = basename(original);
		host = bg;
	});

	test('overlap: the old release serves until the new one is proven, then the primary moves', async () => {
		const result = await new Updater(layout, bg).update();
		expect(result.status).toBe('updated');
		const current = readLink(layout.currentLink)!;
		expect(basename(current)).toBe('20261103120001-aaaaaaaaaaaa');
		// The primary was never stopped before traffic moved to the proven standby.
		const standbyStart = bg.calls.indexOf(`start ${STANDBY}`);
		const firstPrimaryStop = bg.calls.indexOf(`stop ${CONTROL_PLANE}`);
		expect(standbyStart).toBeGreaterThanOrEqual(0);
		expect(firstPrimaryStop).toBeGreaterThan(standbyStart);
		// Cutover, re-asserted while the primary restarts behind the standby, then back.
		expect(bg.socketMoves).toEqual(['standby', 'standby', 'primary']);
		expect(bg.socket).toBe('primary');
		expect(bg.active.get(STANDBY)).toBe(false);
		expect(bg.running).toBe(basename(current));
		expect(existsSync(layout.standbyLink)).toBe(false);
		expect(state().lastSwitch).toMatchObject({ mode: 'overlap', stage: 'commit', from: original, to: current });
		expect(bg.unitsEnsured).toBe(1);
		expect(bg.critical).toBe(0);
	});

	test('fenced: a release with migrations stops the old release before migrating', async () => {
		bg.migrations = ['0001_init.sql', '0003_new.sql'];
		const result = await new Updater(layout, bg).update();
		expect(result.status).toBe('updated');
		expect(bg.calls.indexOf(`stop ${CONTROL_PLANE}`)).toBeLessThan(bg.calls.indexOf(`start ${STANDBY}`));
		expect(state().lastSwitch?.mode).toBe('fenced');
		expect(migrationsInDb()).toEqual(['0001_init.sql', '0003_new.sql']);
	});

	test('a standby that never becomes healthy never receives traffic', async () => {
		bg.unhealthy.add('20261103120001-aaaaaaaaaaaa');
		const result = await new Updater(layout, bg).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(bg.socketMoves).toEqual([]);
		expect(bg.calls).not.toContain(`stop ${CONTROL_PLANE}`);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(state().failedCommits[NEW]).toMatchObject({ cause: 'release', phase: 'standby' });
	});

	test('a bake failure is a code-only revert: traffic back on the untouched primary', async () => {
		bg.failsUnderTraffic = true;
		writeNote('during bake');
		const result = await new Updater(layout, bg).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(bg.socketMoves).toEqual(['standby', 'primary']);
		expect(bg.calls).not.toContain(`stop ${CONTROL_PLANE}`);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(bg.running).toBe(basename(original));
		expect(bg.active.get(STANDBY)).toBe(false);
		// No snapshot restore: writes made while the new release served are kept.
		expect(notes()).toEqual(['before update', 'during bake']);
		expect(state().failedCommits[NEW]).toMatchObject({ cause: 'release', phase: 'bake' });
	});

	test('a fenced bake failure restores the pre-update database', async () => {
		bg.migrations = ['0001_init.sql', '0003_new.sql'];
		bg.failsUnderTraffic = true;
		const result = await new Updater(layout, bg).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(migrationsInDb()).toEqual(['0001_init.sql']);
		expect(bg.running).toBe(basename(original));
		expect(bg.socket as string).toBe('primary');
	});

	test('the first update from a legacy single socket restarts the primary onto its new socket', async () => {
		bg.socket = 'legacy';
		bg.failsUnderTraffic = true;
		// A legacy primary listens on the old path, so its own socket does not answer.
		const probe = bg.probe;
		let legacyPrimary = true;
		bg.probe = async (target) => (target === 'primary' && legacyPrimary ? { ok: false, reason: 'no socket' } : probe(target));
		const start = bg.start;
		bg.start = async (unit) => {
			if (unit === CONTROL_PLANE) legacyPrimary = false;
			await start(unit);
		};
		// A legacy primary unlinks control.sock (its own SOCKET_PATH) when it stops.
		const stop = bg.stop;
		bg.stop = async (unit) => {
			if (unit === CONTROL_PLANE && legacyPrimary) bg.socket = 'legacy';
			await stop(unit);
		};
		const result = await new Updater(layout, bg).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		// While the legacy primary restarted, traffic stayed on the standby.
		expect(bg.socketMoves).toEqual(['standby', 'standby', 'primary']);
		expect(bg.socket as string).toBe('primary');
		expect(bg.running).toBe(basename(original));
	});

	test('the boot guard reverts an update that never committed', async () => {
		const release = makeRelease('20261103000000-dddddddddddd', NEW, ['0001_init.sql'], '0.2.0');
		setLink(layout.standbyLink, release);
		const sw = { kind: 'update', mode: 'overlap', stage: 'cutover', from: original, to: release, previousBefore: older, snapshot: null, commit: NEW, withAgent: false, at: 'then' };
		writeFileSync(layout.stateFile, JSON.stringify({ inProgress: sw, failedCommits: {} }));
		expect(await new Updater(layout, bg).bootRecover()).toBe('reverted');
		expect(readLink(layout.currentLink)).toBe(original);
		expect(existsSync(layout.standbyLink)).toBe(false);
		expect(state().inProgress).toBeUndefined();
		expect(state().failedCommits[NEW]?.cause).toBe('inconclusive');
		expect(bg.calls).toEqual([]);
	});
});

// --------------------------------------------------------------- signed artifacts

describe('signed release artifacts', () => {
	const keys = generateKeyPairSync('ed25519');
	const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
	let bytes: Map<string, Uint8Array>;
	let artifactPath: string;

	function publish(
		input: { version?: string; signWith?: string; tamper?: boolean; updater?: boolean; prerelease?: boolean; also?: PublishedRelease[] } = {},
	) {
		const version = input.version ?? '0.2.0';
		const build = join(root, `artifact-${version}`);
		writeRepo(join(build, 'repo'), ['0001_init.sql']);
		if (input.updater) {
			mkdirSync(join(build, 'updater'), { recursive: true });
			writeFileSync(join(build, 'updater', 'yoal-updated'), '#!/bin/sh\necho stage0');
		}
		artifactPath = join(root, `yoal-${version}-linux-amd64.tar.gz`);
		execFileSync('tar', ['-czf', artifactPath, '-C', build, '.']);
		const manifest = {
			schema: 1,
			version,
			commit: NEW,
			repo: 'owner/yoal',
			channel: 'stable',
			createdAt: '2026-11-05T00:00:00Z',
			updaterVersion: '2.0.0',
			minUpdater: '2.0.0',
			hookProtocol: 1,
			artifacts: {
				'linux-amd64': {
					file: basename(artifactPath),
					sha256: input.tamper ? '0'.repeat(64) : sha256File(artifactPath),
					size: readFileSync(artifactPath).length,
				},
			},
		};
		const body = new TextEncoder().encode(JSON.stringify(manifest));
		bytes = new Map([
			['https://dl/manifest.json', body],
			['https://dl/manifest.json.sig', new TextEncoder().encode(signManifest(body, input.signWith ?? pem))],
		]);
		host.listReleases = async () => [
			{ tag: 'cli-v9.9.9', draft: false, prerelease: false, assets: [] },
			{
				tag: `v${version}`,
				draft: false,
				prerelease: input.prerelease ?? false,
				assets: [
					{ name: 'manifest.json', url: 'https://dl/manifest.json', size: body.length },
					{ name: 'manifest.json.sig', url: 'https://dl/manifest.json.sig', size: 88 },
					{ name: basename(artifactPath), url: 'https://dl/artifact', size: 1 },
				],
			},
			...(input.also ?? []),
		];
	}

	beforeEach(() => {
		host.fetchBytes = async (url) => bytes.get(url)!;
		host.download = async (_url, path) => {
			const body = readFileSync(artifactPath);
			writeFileSync(path, body);
			// Like the real host: the digest is produced while the bytes stream, not read again.
			return { bytes: body.byteLength, sha256: createHash('sha256').update(body).digest('hex') };
		};
		host.extract = async (archive, dest) => void execFileSync('tar', ['-xzf', archive, '-C', dest]);
		host.sha256 = sha256File;
		host.trustedKeys = () => new Map([['test', createPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }))]]);
		host.platform = () => 'linux-amd64';
	});

	test('installs the newest signed release without building on the host', async () => {
		publish();
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'updated', version: '0.2.0' });
		expect(host.calls).not.toContain('build');
		expect(readMeta(readLink(layout.currentLink)!)).toMatchObject({ source: 'artifact', ref: 'main', tag: 'v0.2.0', commit: NEW, status: 'active' });
	});

	test('verifies the checksum computed while streaming; the archive is never hashed twice', async () => {
		publish();
		let rehashed = 0;
		host.sha256 = () => {
			rehashed++;
			return sha256File(artifactPath);
		};
		expect((await new Updater(layout, host).update()).status).toBe('updated');
		expect(rehashed).toBe(0);
	});

	test('a source build after an artifact install tracks the branch, not the installed tag', async () => {
		publish();
		expect((await new Updater(layout, host).update()).status).toBe('updated');
		const asked: string[] = [];
		host.resolveCommit = async (_repo: string, ref: string) => (asked.push(ref), NEWER);
		host.version = '0.3.0\n';
		const result = await new Updater(layout, host).update({ source: 'source' });
		expect(asked).toEqual(['main']);
		expect(result).toMatchObject({ status: 'updated', version: '0.3.0', fromVersion: '0.2.0' });
	});

	test('a legacy artifact meta that recorded the tag as its ref falls back to the default branch', async () => {
		writeFileSync(join(original, 'meta.json'), JSON.stringify({ commit: OLD, version: '0.1.0', source: 'artifact', ref: 'v0.1.0', repo: 'owner/yoal' }));
		const asked: string[] = [];
		host.resolveCommit = async (_repo: string, ref: string) => (asked.push(ref), NEW);
		const check = await new Updater(layout, host).check({ source: 'source' });
		expect(asked).toEqual(['main']);
		expect(check).toMatchObject({ ref: 'main', version: '0.2.0', available: true });
	});

	test('a manifest signed by an untrusted key is refused and not held against the release', async () => {
		publish({ signWith: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
		await expect(new Updater(layout, host).update()).rejects.toThrow(/not trusted/);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(existsSync(layout.stateFile)).toBe(false);
	});

	test('an artifact that does not match its signed checksum is never unpacked', async () => {
		publish({ tamper: true });
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('build-failed');
		expect(result.status === 'build-failed' ? result.reason : '').toMatch(/signed checksum/);
		expect(readdirSync(layout.releasesDir).sort()).toEqual([basename(older), basename(original)].sort());
		expect(existsSync(layout.stateFile)).toBe(false);
	});

	/** A signed-looking canary whose files were never served: installing it would fail loudly. */
	const unreachableCanary = (version: string): PublishedRelease => ({
		tag: `v${version}`,
		draft: false,
		prerelease: true,
		assets: [
			{ name: 'manifest.json', url: `https://dl/${version}/manifest.json`, size: 1 },
			{ name: 'manifest.json.sig', url: `https://dl/${version}/manifest.json.sig`, size: 88 },
		],
	});

	test('the canary channel (default) installs a GitHub prerelease', async () => {
		publish({ prerelease: true });
		const result = await new Updater(layout, host).update();
		expect(result).toMatchObject({ status: 'updated', version: '0.2.0' });
		expect(readMeta(readLink(layout.currentLink)!)).toMatchObject({ source: 'artifact', tag: 'v0.2.0', ref: 'main' });
	});

	test('the stable channel installs the newest promoted release and ignores newer canaries', async () => {
		publish({ also: [unreachableCanary('0.3.0')] });
		const check = await new Updater(layout, host).check({ channel: 'stable' });
		expect(check).toMatchObject({ channel: 'stable', version: '0.2.0', ref: 'v0.2.0', available: true });
		const result = await new Updater(layout, host).update({ channel: 'stable' });
		expect(result).toMatchObject({ status: 'updated', version: '0.2.0' });
	});

	test('the stable channel refuses when nothing has been promoted yet', async () => {
		publish({ prerelease: true });
		await expect(new Updater(layout, host).update({ channel: 'stable' })).rejects.toThrow(/No stable release/);
		await expect(new Updater(layout, host).update({ channel: 'stable', source: 'artifact' })).rejects.toThrow(
			/No signed stable release/,
		);
		expect(readLink(layout.currentLink)).toBe(original);
	});

	test('a stable source build builds the newest stable tag, not the branch head', async () => {
		publish({ also: [unreachableCanary('0.3.0')] });
		const asked: string[] = [];
		host.resolveCommit = async (_repo: string, ref: string) => (asked.push(ref), NEW);
		host.version = '0.2.0\n';
		const result = await new Updater(layout, host).update({ channel: 'stable', source: 'source' });
		expect(asked).toEqual(['v0.2.0']);
		expect(result).toMatchObject({ status: 'updated', version: '0.2.0' });
		// The tracked branch is kept, so switching back to canary builds main again.
		expect(readMeta(readLink(layout.currentLink)!)).toMatchObject({ ref: 'main', commit: NEW });
	});

	test('switching to stable while ahead of it stays on the canary until stable passes it', async () => {
		writeFileSync(join(original, 'meta.json'), JSON.stringify({ commit: OLD, version: '0.3.0', repo: 'owner/yoal' }));
		publish({ also: [unreachableCanary('0.4.0')] });
		const result = await new Updater(layout, host).update({ channel: 'stable' });
		expect(result).toMatchObject({ status: 'up-to-date', version: '0.2.0', fromVersion: '0.3.0' });
		expect(host.logs.some((line) => line.includes('staying on 0.3.0 until stable passes it'))).toBe(true);
	});

	test('source: artifact refuses to build when nothing is published', async () => {
		host.listReleases = async () => [];
		await expect(new Updater(layout, host).update({ source: 'artifact' })).rejects.toThrow(/refusing to build/);
		expect(host.calls).toEqual([]);
	});

	test('the stable channel uses latestStableRelease fast-path without listing 100 releases', async () => {
		publish();
		const listed = await host.listReleases!('owner/yoal');
		let listCalls = 0;
		host.listReleases = async () => {
			listCalls++;
			return listed;
		};
		const stable = listed.find((r) => r.tag === 'v0.2.0')!;
		host.latestStableRelease = async () => stable;
		const check = await new Updater(layout, host).check({ channel: 'stable' });
		expect(check).toMatchObject({ channel: 'stable', version: '0.2.0', available: true });
		expect(listCalls).toBe(0);

		// When /releases/latest points at a non-platform release (e.g. cli-v9.9.9), it falls back cleanly.
		host.latestStableRelease = async () => listed[0]!;
		const fallback = await new Updater(layout, host).check({ channel: 'stable' });
		expect(fallback).toMatchObject({ channel: 'stable', version: '0.2.0', available: true });
		expect(listCalls).toBe(1);
	});

	test('a qualified stage-0 from the release becomes the active updater; an unqualified one does not', async () => {
		publish({ updater: true });
		host.updaterIdentity = async () => '2.1.0+abc123';
		host.qualifyUpdater = async () => ({ ok: false, reason: 'no release-signing keys' });
		const updater = new Updater(layout, host);
		expect((await updater.update()).status).toBe('updated');
		expect(existsSync(join(layout.updaterDir, 'current'))).toBe(false);
		expect(host.logs.some((line) => line.includes('failed its self-test'))).toBe(true);

		publish({ updater: true, version: '0.3.0' });
		host.commit = NEWER;
		host.qualifyUpdater = async () => ({ ok: true });
		expect((await updater.update()).status).toBe('updated');
		expect(basename(readLink(join(layout.updaterDir, 'current'))!)).toBe('2.1.0+abc123');
	});
});

describe('host convergence (release-owned units)', () => {
	const NEW_RELEASE = '20261103120001-aaaaaaaaaaaa';

	test('a release with hooks prepares before its canary and converges before its services restart', async () => {
		const bg = new BlueGreenHost();
		bg.running = basename(original);
		bg.hooks = ['canary', 'prepare', 'converge'];
		const result = await new Updater(layout, bg).update();
		expect(result.status).toBe('updated');
		// The serving release is converged first, then the new one is prepared before it boots.
		expect(bg.calls.slice(0, 2)).toEqual([`hook prepare ${basename(original)}`, `hook converge ${basename(original)} update`]);
		const prepare = bg.calls.indexOf(`hook prepare ${NEW_RELEASE}`);
		expect(prepare).toBeGreaterThan(1);
		expect(prepare).toBeLessThan(bg.calls.indexOf('hook canary'));
		// Commit: the new release's units are written before the primary restarts on it.
		const converge = bg.calls.indexOf(`hook converge ${NEW_RELEASE} update`);
		const primaryRestart = bg.calls.lastIndexOf(`start ${CONTROL_PLANE}`);
		expect(converge).toBeGreaterThan(bg.calls.indexOf(`start ${STANDBY}`));
		expect(converge).toBeLessThan(primaryRestart);
		// The release owns the helper: stage-0's own copy is never rendered over it.
		expect(bg.calls).not.toContain('ensure-helper');
		expect(bg.legacySetups).toBe(0);
	});

	test('a release without the hook gets the built-in helper install and legacy host setup', async () => {
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('updated');
		expect(host.calls).toContain('ensure-helper');
		expect(host.calls.some((call) => call.startsWith('hook converge'))).toBe(false);
		expect(host.legacySetups).toBe(1);
	});

	test('a converge hook that fails falls back to the built-in helper install and still updates', async () => {
		host.hooks = ['canary', 'prepare', 'converge'];
		host.convergeMode = 'error';
		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('updated');
		expect(host.calls).toContain(`hook converge ${NEW_RELEASE} update`);
		expect(host.calls).toContain('ensure-helper');
		expect(host.logs.some((line) => line.includes('converge hook failed'))).toBe(true);
	});

	test('rollback converges the previous release without moving data stores backwards', async () => {
		host.hooks = ['canary', 'prepare', 'converge'];
		const updater = new Updater(layout, host);
		await updater.update();
		host.calls = [];
		expect((await updater.rollback()).status).toBe('rolled-back');
		expect(host.calls).toContain(`hook converge ${basename(original)} rollback`);
		expect(host.calls.indexOf(`hook converge ${basename(original)} rollback`)).toBeLessThan(host.calls.indexOf(`start ${CONTROL_PLANE}`));
	});

	test('an update that finds nothing newer still converges the serving release', async () => {
		host.hooks = ['canary', 'prepare', 'converge'];
		host.version = '0.1.0';
		expect((await new Updater(layout, host).update()).status).toBe('up-to-date');
		expect(host.calls).toEqual([`hook prepare ${basename(original)}`, `hook converge ${basename(original)} update`]);
	});

	test('a release advertising the combined sync hook converges in one hook invocation instead of two', async () => {
		host.hooks = ['canary', 'prepare', 'converge', 'sync'];
		host.version = '0.1.0';
		expect((await new Updater(layout, host).update()).status).toBe('up-to-date');
		expect(host.calls).toEqual([`hook sync ${basename(original)} update`]);
	});

	test('a dry run converges nothing', async () => {
		host.hooks = ['canary', 'prepare', 'converge'];
		expect((await new Updater(layout, host).update({ dryRun: true })).status).toBe('dry-run');
		expect(host.calls).toEqual([]);
		expect(host.legacySetups).toBe(0);
	});
});
