import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeCredsBinary } from './fake-systemd-creds.ts';
import {
	defaultCredsRunner,
	ensureMasterKey,
	finishMasterKeyMigration,
	generateMasterKey,
	migrationBackupFor,
	sealedPathFor,
	sealMasterKey,
	unsealMasterKey,
} from './master-key.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-master-key-'));
let counter = 0;

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fresh /etc/yoal stand-in plus a fake systemd-creds configured with `env`. */
function host(env: Record<string, string> = {}) {
	const dir = join(root, `host-${++counter}`);
	mkdirSync(dir, { recursive: true });
	const log = join(dir, 'creds.log');
	const bin = fakeCredsBinary(dir, { FAKE_CREDS_LOG: log, ...env });
	const plainPath = join(dir, 'master.key');
	return {
		dir,
		bin,
		plainPath,
		sealedPath: sealedPathFor(plainPath),
		/** argv of every fake systemd-creds call. */
		calls: (): string[][] =>
			existsSync(log)
				? readFileSync(log, 'utf8')
						.trim()
						.split('\n')
						.map((line) => JSON.parse(line) as string[])
				: [],
	};
}

describe('sealMasterKey', () => {
	test('refuses when nothing seals or the round trip differs, leaving no file behind', () => {
		for (const env of [{ FAKE_CREDS_FAIL: '1' }, { FAKE_CREDS_CORRUPT: '1' }] as Array<Record<string, string>>) {
			const h = host(env);
			expect(() => sealMasterKey(generateMasterKey(), h.sealedPath, { tpm2: false, bin: h.bin })).toThrow('could not seal the master key');
			expect(existsSync(h.sealedPath)).toBe(false);
			expect(readdirSync(h.dir).some((name) => name.includes('.tmp-'))).toBe(false);
		}
	});

	test('a sealed key does not open on another host', () => {
		const h = host();
		sealMasterKey(generateMasterKey(), h.sealedPath, { tpm2: false, bin: h.bin });
		const other = fakeCredsBinary(mkdtempSync(join(root, 'other-')), { FAKE_CREDS_HOST: 'host-b' });
		expect(() => unsealMasterKey(h.sealedPath, defaultCredsRunner, other)).toThrow('could not decrypt');
	});
});

describe('ensureMasterKey', () => {
	test('create-sealed: a new host never has the plaintext on disk', () => {
		const h = host({ FAKE_CREDS_TPM2: '1' });
		const result = ensureMasterKey({ plainPath: h.plainPath, bin: h.bin });
		expect(result).toMatchObject({ action: 'create-sealed', store: { kind: 'sealed', path: h.sealedPath }, binding: 'host+tpm2', backup: null });
		expect(existsSync(h.plainPath)).toBe(false);
		expect(unsealMasterKey(h.sealedPath, defaultCredsRunner, h.bin)).toBe(result.key);
	});

	test('seal-existing seals the same key and parks the plaintext; finish destroys it', () => {
		const h = host();
		const key = generateMasterKey();
		writeFileSync(h.plainPath, `${key}\n`, { mode: 0o400 });
		const result = ensureMasterKey({ plainPath: h.plainPath, bin: h.bin });
		const backup = migrationBackupFor(h.plainPath);
		expect(result).toMatchObject({ action: 'seal-existing', key, store: { kind: 'sealed' }, binding: 'host', backup });
		expect(existsSync(h.plainPath)).toBe(false);
		expect(readFileSync(backup, 'utf8').trim()).toBe(key);
		expect(unsealMasterKey(h.sealedPath, defaultCredsRunner, h.bin)).toBe(key);

		// A different key in the backup is never deleted.
		expect(finishMasterKeyMigration(h.plainPath, generateMasterKey())).toBeNull();
		expect(existsSync(backup)).toBe(true);
		expect(finishMasterKeyMigration(h.plainPath, key)).toBe(backup);
		expect(existsSync(backup)).toBe(false);
		expect(finishMasterKeyMigration(h.plainPath, key)).toBeNull();

		// The next run keeps the sealed key.
		const again = ensureMasterKey({ plainPath: h.plainPath, bin: h.bin });
		expect(again).toMatchObject({ action: 'keep-sealed', key, binding: null, backup: null });
	});
});
