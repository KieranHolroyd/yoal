import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../packages/db/src/index.ts';
import { LocalObjectStore, buildPrincipal, createCore, type Core } from '../packages/core/src/index.ts';
import { fakeCredsBinary } from './install/fake-systemd-creds.ts';
import { generateMasterKey, sealMasterKey, writePlainMasterKey } from './install/master-key.ts';
import { decrypt, encrypt } from '../packages/core/src/util.ts';
import {
	SEALED_STORES,
	describeCounts,
	keyBytes,
	rewrapDatabase,
	rotateMasterKey,
	totalWrapped,
	verifyDatabase,
	type RotateHost,
} from './rotate-master-key.ts';
import { PRIMARY_UNIT, STANDBY_UNIT } from './systemd/control-plane.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-rotate-'));
let counter = 0;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const WEBHOOK_SECRET = 'webhook-secret-0123456789';
const PUSH = JSON.stringify({ ref: 'refs/heads/main', after: 'abc123', head_commit: { message: 'push' } });

function openCore(dataDir: string, dbPath: string, key: string): { core: Core; close: () => void } {
	const opened = createDb({ path: dbPath });
	const core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dataDir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: keyBytes(key),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
		},
	});
	return { core, close: () => opened.sqlite.close() };
}

/**
 * A control-plane host: /etc/yoal + /var/lib/yoal/data/yoal.db with two org data keys (one
 * from a secret, one from a sealed database credential) and one GitHub webhook secret.
 */
async function seededHost(options: { sealed?: boolean } = {}) {
	const dir = join(root, `host-${++counter}`);
	const etc = join(dir, 'etc');
	const dataDir = join(dir, 'var', 'data');
	mkdirSync(etc, { recursive: true });
	const dbPath = join(dataDir, 'yoal.db');
	const plainPath = join(etc, 'master.key');
	const credsBin = fakeCredsBinary(dir);
	const key = generateMasterKey();
	if (options.sealed) sealMasterKey(key, `${plainPath}.cred`, { tpm2: false, bin: credsBin });
	else writePlainMasterKey(plainPath, key);

	const { core, close } = openCore(dataDir, dbPath, key);
	await core.secrets.set(owner, { name: 'API_KEY', value: 'org-1-secret' });
	const sealedCredential = core.secrets.seal('org_2', 'db-password');
	await core.projects.create(owner, { name: 'app', slug: 'app', runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	core.builds.upsertGitSource(owner, core.projects.requireRow(owner, 'app'), {
		repoUrl: 'https://github.com/acme/app.git',
		branch: 'main',
		rootDir: '.',
		buildCommand: 'bun run build',
		outputDir: 'dist',
		webhookSecret: WEBHOOK_SECRET,
		enabled: true,
	});
	// Two stores sealed with the master key itself (D489): a token signing key and the node CA.
	core.signingKeys.ensureSync('oidc');
	core.nodeCa.issue();
	close();
	return {
		dir,
		dbPath,
		plainPath,
		sealedPath: `${plainPath}.cred`,
		backupsDir: join(dir, 'var', 'backups'),
		credsBin,
		key,
		/** Everything the master key protects opens with `key`, through the real services. */
		async opensWith(candidate: string): Promise<boolean> {
			const { core, close } = openCore(dataDir, dbPath, candidate);
			try {
				if (core.secrets.getValue('org_1', 'API_KEY')?.value !== 'org-1-secret') return false;
				if (core.secrets.open('org_2', sealedCredential) !== 'db-password') return false;
				if (!core.signingKeys.activePrivateKeyPem('oidc').privateKeyPem.includes('PRIVATE KEY')) return false;
				if (!core.nodeCa.bundle().includes('CERTIFICATE')) return false;
				const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(PUSH).digest('hex')}`;
				const build = await core.builds.handleGithubWebhook(core.projects.requireRow(owner, 'app'), PUSH, signature, 'push');
				return build !== null;
			} catch {
				return false;
			} finally {
				close();
			}
		},
		wrapped(): string[] {
			const db = new Database(dbPath);
			try {
				return [
					...db.query<{ v: string }, []>('SELECT wrapped_key AS v FROM org_keys ORDER BY org_id').all(),
					...db.query<{ v: string }, []>('SELECT webhook_secret AS v FROM git_sources ORDER BY id').all(),
				].map((row) => row.v);
			} finally {
				db.close();
			}
		},
		leftovers(): string[] {
			return readdirSync(etc).filter((name) => /\.(new|old)$|\.tmp-/.test(name));
		},
	};
}

function fakeHost(options: { healthy?: boolean; active?: string[]; confirm?: boolean } = {}) {
	const active = new Set(options.active ?? [PRIMARY_UNIT]);
	const events: string[] = [];
	const host: RotateHost = {
		log: () => {},
		isActive: (unit) => active.has(unit),
		stop: (unit) => {
			active.delete(unit);
			events.push(`stop ${unit}`);
		},
		start: (unit) => {
			active.add(unit);
			events.push(`start ${unit}`);
		},
		healthy: () => options.healthy ?? true,
		confirm: async () => {
			events.push('confirm');
			return options.confirm ?? true;
		},
	};
	return { host, events, active };
}

describe('rotateMasterKey', () => {
	test('plaintext store: the new key opens everything, the old one nothing', async () => {
		const h = await seededHost();
		const { host, events } = fakeHost({ active: [PRIMARY_UNIT, STANDBY_UNIT] });
		const result = await rotateMasterKey({ plainPath: h.plainPath, dbPath: h.dbPath, backupsDir: h.backupsDir }, host);
		expect(result).toMatchObject({ status: 'rotated', store: { kind: 'plain', path: h.plainPath }, counts: { orgKeys: 2, webhookSecrets: 1 }, resumed: false });
		expect(result.counts.stores['signing_keys.private_sealed']).toBeGreaterThanOrEqual(1);
		expect(result.counts.stores['node_ca.key_sealed']).toBe(1);

		const newKey = readFileSync(h.plainPath, 'utf8').trim();
		expect(newKey).not.toBe(h.key);
		expect(statSync(h.plainPath).mode & 0o777).toBe(0o400);
		expect(await h.opensWith(newKey)).toBe(true);
		expect(await h.opensWith(h.key)).toBe(false);
		expect(h.leftovers()).toEqual([]);

		// Both slots stop before the re-wrap; only the primary comes back.
		expect(events).toEqual(['confirm', `stop ${PRIMARY_UNIT}`, `stop ${STANDBY_UNIT}`, `start ${PRIMARY_UNIT}`]);

		// The snapshot is the pre-rotation database, still on the old key.
		expect(result.snapshot).toStartWith(join(h.backupsDir, 'pre-key-rotation-'));
		expect(statSync(result.snapshot!).mode & 0o777).toBe(0o600);
		const snapshot = new Database(result.snapshot!);
		expect(verifyDatabase(snapshot, keyBytes(h.key))).toMatchObject({ orgKeys: 2, webhookSecrets: 1 });
		snapshot.close();

		// The rotation is in the audit log: one platform row and one per organisation key.
		const db = new Database(h.dbPath);
		const audit = db
			.query<{ org_id: string | null; actor_type: string; resource: string }, []>(
				"SELECT org_id, actor_type, resource FROM audit_log WHERE action = 'platform.master_key_rotate' ORDER BY org_id",
			)
			.all();
		db.close();
		expect(audit).toEqual([
			{ org_id: null, actor_type: 'system', resource: 'master-key' },
			{ org_id: 'org_1', actor_type: 'system', resource: 'master-key' },
			{ org_id: 'org_2', actor_type: 'system', resource: 'master-key' },
		]);
	});

	test('a control plane that does not come back rolls the database and the key back', async () => {
		const h = await seededHost();
		const before = h.wrapped();
		const { host, events, active } = fakeHost({ healthy: false });
		await expect(rotateMasterKey({ plainPath: h.plainPath, dbPath: h.dbPath, backupsDir: h.backupsDir, yes: true }, host)).rejects.toThrow(
			'rolled back, the old key is in use again',
		);
		expect(readFileSync(h.plainPath, 'utf8').trim()).toBe(h.key);
		expect(await h.opensWith(h.key)).toBe(true);
		expect(h.wrapped()).not.toEqual(before); // re-wrapped back, with fresh nonces
		expect(h.leftovers()).toEqual([]);
		expect(active.has(PRIMARY_UNIT)).toBe(true);
		expect(events.at(-1)).toBe(`start ${PRIMARY_UNIT}`);
	});

	test('resumes a rotation that committed the database but crashed before the switch', async () => {
		const h = await seededHost();
		const newKey = generateMasterKey();
		writePlainMasterKey(`${h.plainPath}.new`, newKey);
		const db = new Database(h.dbPath);
		rewrapDatabase(db, keyBytes(h.key), keyBytes(newKey));
		db.close();

		const { host, events } = fakeHost();
		const result = await rotateMasterKey({ plainPath: h.plainPath, dbPath: h.dbPath, backupsDir: h.backupsDir }, host);
		expect(result).toMatchObject({ status: 'rotated', resumed: true, snapshot: null });
		expect(events[0]).toBe(`stop ${PRIMARY_UNIT}`); // no confirmation needed to finish
		expect(readFileSync(h.plainPath, 'utf8').trim()).toBe(newKey);
		expect(await h.opensWith(newKey)).toBe(true);
		expect(h.leftovers()).toEqual([]);
	});
});

describe('rewrapDatabase stores (D489)', () => {
	const oldKey = keyBytes(generateMasterKey());
	const newKey = keyBytes(generateMasterKey());
	const text = (value: string) => new TextEncoder().encode(value);

	/** One row per store, written in the exact format each service uses. */
	function seeded(): Database {
		const db = new Database(':memory:');
		db.run('CREATE TABLE org_keys (org_id TEXT PRIMARY KEY, wrapped_key TEXT NOT NULL)');
		db.run('CREATE TABLE git_sources (id TEXT PRIMARY KEY, webhook_secret TEXT)');
		db.run('CREATE TABLE pipeline_repositories (id TEXT PRIMARY KEY, webhook_secret TEXT)');
		db.run('CREATE TABLE ingress_certificates (id TEXT PRIMARY KEY, key_sealed TEXT NOT NULL)');
		db.run('CREATE TABLE signing_keys (kid TEXT PRIMARY KEY, private_sealed TEXT NOT NULL)');
		db.run('CREATE TABLE node_ca (id TEXT PRIMARY KEY, key_sealed TEXT NOT NULL)');
		db.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
		const dek = encrypt(oldKey, new Uint8Array(32).fill(7));
		db.run('INSERT INTO org_keys VALUES (?, ?)', [
			'org_a',
			Buffer.concat([Buffer.from(dek.nonce, 'base64'), Buffer.from(dek.ciphertext, 'base64')]).toString('base64'),
		]);
		const colon = (value: string) => {
			const sealed = encrypt(oldKey, text(value));
			return `${sealed.nonce}:${sealed.ciphertext}`;
		};
		db.run('INSERT INTO git_sources VALUES (?, ?), (?, NULL)', ['gs_1', colon('git-secret'), 'gs_2']);
		db.run('INSERT INTO pipeline_repositories VALUES (?, ?)', ['prp_1', colon('pipeline-secret')]);
		db.run('INSERT INTO ingress_certificates VALUES (?, ?)', ['cert_1', JSON.stringify(encrypt(oldKey, text('tls-key')))]);
		const jwk = encrypt(oldKey, text('{"d":"x"}'));
		db.run('INSERT INTO signing_keys VALUES (?, ?)', ['k_1', JSON.stringify({ nonce: jwk.nonce, ciphertext: jwk.ciphertext })]);
		db.run('INSERT INTO node_ca VALUES (?, ?)', ['nca_1', JSON.stringify(encrypt(oldKey, text('ca-key')))]);
		db.run('INSERT INTO settings VALUES (?, ?), (?, ?)', [
			'pipelines.oidc.signing_key',
			JSON.stringify({ kid: 'legacy', ...encrypt(oldKey, text('legacy-pem')) }),
			'something.else',
			'{"nonce":"not-sealed"}',
		]);
		return db;
	}

	test('every store the master key seals is re-wrapped and still opens to the same bytes', () => {
		const db = seeded();
		const before = verifyDatabase(db, oldKey);
		expect(before.stores).toEqual(Object.fromEntries(SEALED_STORES.map((store) => [store.name, 1])));
		expect(totalWrapped(before)).toBe(SEALED_STORES.length);
		expect(describeCounts(before)).toContain('1 pipeline webhook secrets');

		rewrapDatabase(db, oldKey, newKey);
		expect(verifyDatabase(db, newKey)).toEqual(before);
		expect(() => verifyDatabase(db, oldKey)).toThrow('does not open with this master key');

		// Other members of a JSON envelope survive, and unrelated settings are left alone.
		const legacy = db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'pipelines.oidc.signing_key'").get()!;
		const envelope = JSON.parse(legacy.value) as { kid: string; nonce: string; ciphertext: string };
		expect(envelope.kid).toBe('legacy');
		expect(new TextDecoder().decode(decrypt(newKey, envelope.ciphertext, envelope.nonce))).toBe('legacy-pem');
		expect(db.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'something.else'").get()!.value).toBe('{"nonce":"not-sealed"}');
		const pipeline = db.query<{ webhook_secret: string }, []>('SELECT webhook_secret FROM pipeline_repositories').get()!;
		const [nonce, ciphertext] = pipeline.webhook_secret.split(':');
		expect(new TextDecoder().decode(decrypt(newKey, ciphertext!, nonce!))).toBe('pipeline-secret');
		db.close();
	});

	test('one value sealed with another key stops the re-wrap and changes nothing', () => {
		const db = seeded();
		const stray = encrypt(keyBytes(generateMasterKey()), text('tls-key'));
		db.run("UPDATE ingress_certificates SET key_sealed = ? WHERE id = 'cert_1'", [JSON.stringify(stray)]);
		const snapshot = db.query<{ wrapped_key: string }, []>('SELECT wrapped_key FROM org_keys').get()!.wrapped_key;
		expect(() => rewrapDatabase(db, oldKey, newKey)).toThrow('ingress_certificates cert_1 (key_sealed) does not open');
		expect(db.query<{ wrapped_key: string }, []>('SELECT wrapped_key FROM org_keys').get()!.wrapped_key).toBe(snapshot);
		db.close();
	});

	test('the audit row commits with the re-wrap and is skipped on databases without the table', () => {
		const db = seeded();
		expect(() => rewrapDatabase(db, oldKey, newKey, { action: 'platform.master_key_rotate', now: 1 })).not.toThrow();
		db.run(`CREATE TABLE audit_log (id TEXT PRIMARY KEY, org_id TEXT, actor_type TEXT NOT NULL, actor_id TEXT, action TEXT NOT NULL,
			resource TEXT NOT NULL, resource_id TEXT, args_json TEXT, result TEXT NOT NULL, created_at INTEGER NOT NULL)`);
		rewrapDatabase(db, newKey, oldKey, { action: 'platform.master_key_rotate_rollback', now: 2 });
		const rows = db.query<{ org_id: string | null; actor_id: string; args_json: string }, []>('SELECT org_id, actor_id, args_json FROM audit_log ORDER BY org_id').all();
		expect(rows.map((row) => row.org_id)).toEqual([null, 'org_a']);
		expect(rows[0]!.actor_id).toBe('yoal-rotate-master-key');
		expect(JSON.parse(rows[0]!.args_json)).toMatchObject({ orgKeys: 1, webhookSecrets: 2, privateKeys: 4 });
		db.close();
	});
});
