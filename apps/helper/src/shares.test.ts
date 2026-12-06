import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShareMounter } from './shares.ts';
import type { CommandRunner } from './wireguard.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-shares-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface FakeOptions {
	mountCode?: number;
	mountStderr?: string;
	umountCode?: number;
	/** Paths `mountpoint -q` reports as mounted. Mutated by fake mount/umount calls. */
	mounted?: Set<string>;
	/** Capture the credentials file while the mount call runs. */
	onMount?: (argv: string[]) => void;
}

function runner(calls: string[][], options: FakeOptions = {}): CommandRunner {
	const mounted = options.mounted ?? new Set<string>();
	return async (argv) => {
		calls.push(argv);
		if (argv[0] === 'mountpoint') return { code: mounted.has(argv[2]!) ? 0 : 1, stdout: '', stderr: '' };
		if (argv[0] === 'mount') {
			options.onMount?.(argv);
			const code = options.mountCode ?? 0;
			if (code === 0) mounted.add(argv.at(-1)!);
			return { code, stdout: '', stderr: code ? (options.mountStderr ?? 'permission denied') : '' };
		}
		if (argv[0] === 'umount') {
			const code = options.umountCode ?? 0;
			if (code === 0) mounted.delete(argv[1]!);
			return { code, stdout: '', stderr: code ? 'target is busy' : '' };
		}
		return { code: 0, stdout: '', stderr: '' };
	};
}

function mounter(name: string, calls: string[][], options: FakeOptions = {}) {
	return new ShareMounter({
		root: join(dir, name, 'mnt'),
		credentialsDir: join(dir, name, 'run'),
		runner: runner(calls, options),
	});
}

describe('ShareMounter', () => {
	test('mounts SMB as //server/share and removes the credentials file afterwards', async () => {
		const calls: string[][] = [];
		let credentials = '';
		let credentialsPath = '';
		const result = await mounter('smb', calls, {
			onMount: (argv) => {
				credentialsPath = argv[4]!.split(',').find((option) => option.startsWith('credentials='))!.slice(12);
				credentials = readFileSync(credentialsPath, 'utf8');
			},
		}).mount({
			id: 'backups',
			protocol: 'smb',
			server: 'nas.home',
			exportPath: '/backups',
			readOnly: false,
			username: 'yoal',
			password: 'secret',
			domain: 'HOME',
		});
		expect(result.mounted).toBe(true);
		const mount = calls.find((call) => call[0] === 'mount')!;
		expect(mount.slice(0, 3)).toEqual(['mount', '-t', 'cifs']);
		expect(mount[4]!.startsWith('rw,vers=3.0,')).toBe(true);
		expect(mount[5]).toBe('//nas.home/backups');
		expect(credentials).toBe('username=yoal\npassword=secret\ndomain=HOME\n');
		// The credentials live outside the mount root and are gone once the mount returns.
		expect(credentialsPath.startsWith(join(dir, 'smb', 'run'))).toBe(true);
		expect(existsSync(credentialsPath)).toBe(false);
	});

	test('unmount never deletes files: a busy share is reported and left in place', async () => {
		const calls: string[][] = [];
		const mountPath = join(dir, 'busy', 'mnt', 'media');
		mkdirSync(mountPath, { recursive: true });
		writeFileSync(join(mountPath, 'precious.txt'), 'data');
		const result = await mounter('busy', calls, { mounted: new Set([mountPath]), umountCode: 32 }).unmount('media');
		expect(result).toEqual({ id: 'media', mounted: true, error: 'target is busy' });
		expect(existsSync(join(mountPath, 'precious.txt'))).toBe(true);
	});

	test('refuses invalid ids, servers, paths and credentials', async () => {
		const m = mounter('invalid', []);
		await expect(m.mount({ id: '../etc', protocol: 'nfs', server: 'x', exportPath: '/x', readOnly: true })).rejects.toThrow(
			/invalid share id/,
		);
		await expect(m.mount({ id: 'okay', protocol: 'nfs', server: 'x;rm', exportPath: '/x', readOnly: true })).rejects.toThrow(
			/invalid share server/,
		);
		await expect(m.mount({ id: 'okay', protocol: 'nfs', server: 'x', exportPath: 'relative', readOnly: true })).rejects.toThrow(
			/invalid export path/,
		);
		await expect(m.mount({ id: 'okay', protocol: 'nfs', server: 'x', exportPath: '/a/../b', readOnly: true })).rejects.toThrow(
			/invalid export path/,
		);
		await expect(
			m.mount({ id: 'okay', protocol: 'smb', server: 'x', exportPath: '/a', readOnly: true, username: 'u', password: 'p\nx=1' }),
		).rejects.toThrow(/invalid SMB password/);
		await expect(
			m.mount({ id: 'okay', protocol: 'nfs', server: 'x', exportPath: '/a', readOnly: true, username: 'u' }),
		).rejects.toThrow(/NFS shares do not take SMB credentials/);
	});
});
