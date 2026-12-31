import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
	AGENT,
	CONTROL_PLANE,
	IDENTITY,
	MAIL,
	LITESTREAM,
	STANDBY,
	type Host,
	type HookOutcome,
	type Layout,
	type PublishedRelease,
	type SocketTarget,
	type UpdateState,
	Updater,
	assembleRelease,
	layoutFromEnv,
	readLink,
	setLink,
} from './updater.ts';
import { prepareScratch } from '../release/canary.ts';
import { sha256File, signManifest } from './signing.ts';

const OLD = '0'.repeat(40);
const NEW = 'a'.repeat(40);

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
	test('never downgrades unless forced', async () => {
		host.version = '0.0.5';
		const updater = new Updater(layout, host);
		expect((await updater.update()).status).toBe('up-to-date');
		expect(host.calls).toEqual([]);
		const forced = await updater.update({ force: true });
		expect(forced).toMatchObject({ status: 'updated', version: '0.0.5', fromVersion: '0.1.0' });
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

	test('mail and identity follow the agent onto the new release, and back', async () => {
		host.enrolled = true;
		for (const unit of [AGENT, MAIL]) host.active.set(unit, true);
		const updater = new Updater(layout, host);
		expect((await updater.update({ withAgent: true })).status).toBe('updated');
		const after = host.calls.slice(host.calls.indexOf(`start ${AGENT}`));
		expect(after).toContain(`try-restart ${MAIL}`);
		expect(after).toContain(`start ${MAIL}`);
		// A stopped unit stays stopped.
		expect(after).toContain(`try-restart ${IDENTITY}`);
		expect(host.calls).not.toContain(`start ${IDENTITY}`);

		host.calls.length = 0;
		await updater.rollback({ withAgent: true });
		expect(host.calls).toContain(`start ${MAIL}`);
		expect(host.calls).toContain(`try-restart ${IDENTITY}`);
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
});

describe('rollback', () => {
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

// --------------------------------------------------------------- failure attribution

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

	test('a standby that never becomes healthy never receives traffic', async () => {
		bg.unhealthy.add('20261103120001-aaaaaaaaaaaa');
		const result = await new Updater(layout, bg).update();
		expect(result).toMatchObject({ status: 'rolled-back', recovered: true });
		expect(bg.socketMoves).toEqual([]);
		expect(bg.calls).not.toContain(`stop ${CONTROL_PLANE}`);
		expect(readLink(layout.currentLink)).toBe(original);
		expect(state().failedCommits[NEW]).toMatchObject({ cause: 'release', phase: 'standby' });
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

	test('coreArtifacts hard-links unchanged Caddy/Litestream from current and downloads only changed binaries', async () => {
		const version = '0.2.0';
		// Seed current release with an existing Caddy and Litestream binary.
		mkdirSync(join(original, 'caddy'), { recursive: true });
		mkdirSync(join(original, 'litestream'), { recursive: true });
		writeFileSync(join(original, 'caddy', 'caddy'), '#!/bin/sh\necho caddy-v1\n', { mode: 0o755 });
		writeFileSync(join(original, 'litestream', 'litestream'), '#!/bin/sh\necho litestream-v1\n', { mode: 0o755 });
		const unchangedCaddyHash = sha256File(join(original, 'caddy', 'caddy'));

		// Build slim core tarball + unchanged caddy tarball + changed litestream tarball.
		const coreDir = join(root, 'core-build');
		writeRepo(join(coreDir, 'repo'), ['0001_init.sql']);
		const corePath = join(root, `yoal-core-${version}-linux-amd64.tar.gz`);
		execFileSync('tar', ['-czf', corePath, '-C', coreDir, '.']);

		const caddyDir = join(root, 'caddy-build');
		mkdirSync(caddyDir, { recursive: true });
		writeFileSync(join(caddyDir, 'caddy'), '#!/bin/sh\necho caddy-v1\n', { mode: 0o755 });
		const caddyPath = join(root, `yoal-caddy-${version}-linux-amd64.tar.gz`);
		execFileSync('tar', ['-czf', caddyPath, '-C', caddyDir, 'caddy']);

		const lsDir = join(root, 'ls-build');
		mkdirSync(lsDir, { recursive: true });
		writeFileSync(join(lsDir, 'litestream'), '#!/bin/sh\necho litestream-v2\n', { mode: 0o755 });
		const changedLsHash = sha256File(join(lsDir, 'litestream'));
		const lsPath = join(root, `yoal-litestream-${version}-linux-amd64.tar.gz`);
		execFileSync('tar', ['-czf', lsPath, '-C', lsDir, 'litestream']);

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
				'linux-amd64': { file: 'yoal-0.2.0-linux-amd64.tar.gz', sha256: 'f'.repeat(64), size: 999_999 },
			},
			coreArtifacts: {
				'linux-amd64': { file: basename(corePath), sha256: sha256File(corePath), size: readFileSync(corePath).length },
			},
			bundledBinaries: {
				'linux-amd64': {
					caddy: {
						file: basename(caddyPath),
						sha256: sha256File(caddyPath),
						size: readFileSync(caddyPath).length,
						binarySha256: unchangedCaddyHash,
					},
					litestream: {
						file: basename(lsPath),
						sha256: sha256File(lsPath),
						size: readFileSync(lsPath).length,
						binarySha256: changedLsHash,
					},
				},
			},
		};
		const body = new TextEncoder().encode(JSON.stringify(manifest));
		bytes = new Map([
			['https://dl/manifest.json', body],
			['https://dl/manifest.json.sig', new TextEncoder().encode(signManifest(body, pem))],
		]);
		const downloaded: string[] = [];
		const fileByUrl = new Map<string, string>([
			['https://dl/core', corePath],
			['https://dl/caddy', caddyPath],
			['https://dl/litestream', lsPath],
		]);
		host.listReleases = async () => [
			{
				tag: `v${version}`,
				draft: false,
				prerelease: false,
				assets: [
					{ name: 'manifest.json', url: 'https://dl/manifest.json', size: body.length },
					{ name: 'manifest.json.sig', url: 'https://dl/manifest.json.sig', size: 88 },
					{ name: 'yoal-0.2.0-linux-amd64.tar.gz', url: 'https://dl/full', size: 999_999 },
					{ name: basename(corePath), url: 'https://dl/core', size: readFileSync(corePath).length },
					{ name: basename(caddyPath), url: 'https://dl/caddy', size: readFileSync(caddyPath).length },
					{ name: basename(lsPath), url: 'https://dl/litestream', size: readFileSync(lsPath).length },
				],
			},
		];
		host.download = async (url, path) => {
			downloaded.push(url);
			const src = fileByUrl.get(url);
			if (!src) throw new Error(`unexpected download ${url}`);
			const buf = readFileSync(src);
			writeFileSync(path, buf);
			return { bytes: buf.byteLength, sha256: createHash('sha256').update(buf).digest('hex') };
		};

		const result = await new Updater(layout, host).update();
		expect(result.status).toBe('updated');
		// Full tarball and unchanged Caddy were NEVER downloaded; only slim core + changed Litestream.
		expect(downloaded.sort()).toEqual(['https://dl/core', 'https://dl/litestream']);
		const next = readLink(layout.currentLink)!;
		expect(readFileSync(join(next, 'caddy', 'caddy'), 'utf8')).toContain('caddy-v1');
		expect(readFileSync(join(next, 'litestream', 'litestream'), 'utf8')).toContain('litestream-v2');
	});

});
