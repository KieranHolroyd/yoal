import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ageDecrypt,
	ageEncrypt,
	chachaPolyOpen,
	chachaPolySeal,
	fingerprint,
} from './recovery-kit.ts';

const WF = 10; // low scrypt work factor keeps tests fast; production uses 18

describe('ChaCha20-Poly1305 (RFC 8439)', () => {
	test('§2.8.2 AEAD test vector', () => {
		const key = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
		const nonce = Uint8Array.from([7, 0, 0, 0, 0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47]);
		const aad = Uint8Array.from([0x50, 0x51, 0x52, 0x53, 0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7]);
		const pt = new TextEncoder().encode(
			"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
		);
		const sealed = Buffer.from(chachaPolySeal(key, nonce, pt, aad));
		expect(sealed.subarray(0, 16).toString('hex')).toBe('d31a8d34648e60db7b86afbc53ef7ec2');
		expect(sealed.subarray(sealed.length - 16).toString('hex')).toBe('1ae10b594f09e26a7e902ecbd0600691');
		expect(Buffer.from(chachaPolyOpen(key, nonce, sealed, aad)!).toString()).toBe(Buffer.from(pt).toString());
		sealed[3]! ^= 1;
		expect(chachaPolyOpen(key, nonce, sealed, aad)).toBeNull();
	});
});

describe('age (scrypt recipient)', () => {
	test('detects tampering with the header and the payload', () => {
		const file = ageEncrypt(new TextEncoder().encode('secret'), 'a long enough passphrase', WF);
		const header = Buffer.from(file);
		const macAt = header.indexOf('\n--- ') + 6;
		header[macAt] = header[macAt] === 0x41 ? 0x42 : 0x41;
		expect(() => ageDecrypt(header, 'a long enough passphrase')).toThrow();
		const payload = Buffer.from(file);
		payload[payload.length - 1]! ^= 1;
		expect(() => ageDecrypt(payload, 'a long enough passphrase')).toThrow(/authentication failed/);
		expect(() => ageDecrypt(file.subarray(0, file.length - 20), 'a long enough passphrase')).toThrow();
	});
});

describe('CLI', () => {
	function setup() {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-kit-'));
		writeFileSync(join(dir, 'master.key'), 'b3JpZ2luYWwta2V5\n', { mode: 0o400 });
		writeFileSync(join(dir, 'yoal.env'), 'YOAL_PLATFORM_ORIGIN=https://control.example.com\nR2_BUCKET=bucket\n');
		writeFileSync(join(dir, 'pass'), 'correct horse battery staple\n');
		const run = (...args: string[]) =>
			spawnSync(process.execPath, [join(import.meta.dir, 'recovery-kit.ts'), ...args, '--passphrase-file', join(dir, 'pass'), '--work-factor', String(WF)], {
				env: { ...process.env, YOAL_ETC_DIR: dir, YOAL_RECOVERY_PASSPHRASE_FILE: '' },
				encoding: 'utf8',
			});
		return { dir, run };
	}

	test('export → verify → import onto a host with a different key', () => {
		const { dir, run } = setup();
		const kitPath = join(dir, 'kit.age');
		const exported = run('export', '--out', kitPath, '--include-env');
		expect(exported.status).toBe(0);
		expect(exported.stdout).toContain(fingerprint('b3JpZ2luYWwta2V5'));
		expect(exported.stdout).not.toContain('b3JpZ2luYWwta2V5');
		expect(statSync(kitPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(kitPath, 'utf8')).not.toContain('bucket');

		expect(run('verify', kitPath).status).toBe(0);

		// A fresh install generated a different key: import must refuse without --force.
		rmSync(join(dir, 'master.key'));
		writeFileSync(join(dir, 'master.key'), 'ZnJlc2gta2V5\n', { mode: 0o400 });
		writeFileSync(join(dir, 'yoal.env'), 'R2_BUCKET=other\n');
		const mismatch = run('verify', kitPath);
		expect(mismatch.status).toBe(1);
		expect(mismatch.stderr).toContain('fingerprint is');
		const refused = run('import', kitPath);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain('--force');

		const imported = run('import', kitPath, '--force', '--restore-env');
		expect(imported.status).toBe(0);
		expect(readFileSync(join(dir, 'master.key'), 'utf8')).toBe('b3JpZ2luYWwta2V5\n');
		expect(statSync(join(dir, 'master.key')).mode & 0o777).toBe(0o400);
		expect(readFileSync(join(dir, 'yoal.env'), 'utf8')).toContain('R2_BUCKET=bucket');
		const backups = readdirSync(dir).filter((name) => name.includes('.pre-recovery-'));
		expect(backups.some((name) => name.startsWith('master.key.'))).toBe(true);
		expect(backups.some((name) => name.startsWith('yoal.env.'))).toBe(true);
		expect(run('verify', kitPath).status).toBe(0);
	});

	test('wrong passphrase fails without touching the master key', () => {
		const { dir, run } = setup();
		const kitPath = join(dir, 'kit.age');
		expect(run('export', '--out', kitPath).status).toBe(0);
		writeFileSync(join(dir, 'pass'), 'not the right passphrase\n');
		const result = run('import', kitPath, '--force');
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('wrong passphrase');
		expect(readFileSync(join(dir, 'master.key'), 'utf8')).toBe('b3JpZ2luYWwta2V5\n');
	});
});
