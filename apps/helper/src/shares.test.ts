import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
<<<<<<< Updated upstream
import { ShareMounter } from './shares.ts';
=======
import { explainMountError, localAccount, ShareMounter } from './shares.ts';
>>>>>>> Stashed changes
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

function mounter(
	name: string,
	calls: string[][],
	options: FakeOptions = {},
	extra: { owner?: { uid: number; gid: number }; mountsTable?: string } = {},
) {
	let mountsFile: string | undefined;
	if (extra.mountsTable !== undefined) {
		mkdirSync(join(dir, name), { recursive: true });
		mountsFile = join(dir, name, 'mounts');
		writeFileSync(mountsFile, extra.mountsTable);
	}
	return new ShareMounter({
		root: join(dir, name, 'mnt'),
		credentialsDir: join(dir, name, 'run'),
		runner: runner(calls, options),
		...(extra.owner ? { owner: async () => extra.owner! } : {}),
		...(mountsFile ? { mountsFile } : {}),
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

<<<<<<< Updated upstream
=======
	test('presents SMB files as the agent user and seals an encrypted share (D291)', async () => {
		const calls: string[][] = [];
		const mountPath = join(dir, 'sealed', 'mnt', 'storagebox');
		const result = await mounter(
			'sealed',
			calls,
			{},
			{
				owner: { uid: 992, gid: 979 },
				mountsTable: `//box.example/box ${mountPath} cifs rw,nosuid,nodev,noatime,vers=3.0,seal,uid=992,gid=979 0 0\n`,
			},
		).mount({
			id: 'storagebox',
			protocol: 'smb',
			server: 'box.example',
			exportPath: '/box',
			readOnly: false,
			encrypt: true,
			username: 'u1',
			password: 'secret',
		});
		expect(result).toMatchObject({ mounted: true, encrypted: true });
		const options = calls.find((call) => call[0] === 'mount')![4]!.split(',');
		expect(options).toContain('uid=992');
		expect(options).toContain('gid=979');
		expect(options).toContain('seal');
		expect(options).toContain('file_mode=0770');
	});

	test('reports a mount the kernel did not seal as unencrypted', async () => {
		const calls: string[][] = [];
		const mountPath = join(dir, 'clear', 'mnt', 'media');
		const result = await mounter('clear', calls, {}, { mountsTable: `//nas/media ${mountPath} cifs rw,vers=3.0 0 0\n` }).mount({
			id: 'media',
			protocol: 'smb',
			server: 'nas',
			exportPath: '/media',
			readOnly: false,
			username: 'u',
			password: 'p',
		});
		expect(result).toMatchObject({ mounted: true, encrypted: false });
		expect(calls.find((call) => call[0] === 'mount')![4]!.split(',')).not.toContain('seal');
	});

	test('refuses to encrypt an NFS export', async () => {
		await expect(
			mounter('nfs-seal', []).mount({ id: 'media', protocol: 'nfs', server: '10.0.0.5', exportPath: '/x', readOnly: true, encrypt: true }),
		).rejects.toThrow('only SMB shares can be encrypted');
	});

	test('localAccount reads uid and gid from a passwd file', async () => {
		const passwd = join(dir, 'passwd');
		writeFileSync(passwd, 'root:x:0:0:root:/root:/bin/bash\nyoal:x:992:979::/var/lib/yoal:/usr/sbin/nologin\n');
		expect(await localAccount('yoal', passwd)).toEqual({ uid: 992, gid: 979 });
		expect(await localAccount('nobody-here', passwd)).toBeNull();
	});

	test('is idempotent: an existing mount is reported without mounting again', async () => {
		const calls: string[][] = [];
		const mountPath = join(dir, 'again', 'mnt', 'media');
		const result = await mounter('again', calls, { mounted: new Set([mountPath]) }).mount({
			id: 'media',
			protocol: 'smb',
			server: 'nas',
			exportPath: '/media',
			readOnly: false,
		});
		expect(result).toMatchObject({ mounted: true, error: null });
		expect(calls.some((call) => call[0] === 'mount')).toBe(false);
	});

	test('reports a failed mount with a hint and removes the empty mount point', async () => {
		const calls: string[][] = [];
		const result = await mounter('bad', calls, { mountCode: 32, mountStderr: 'mount: wrong fs type, bad option' }).mount({
			id: 'broken',
			protocol: 'nfs',
			server: '10.0.0.5',
			exportPath: '/x',
			readOnly: true,
		});
		expect(result.mounted).toBe(false);
		expect(result.error).toContain('nfs-common');
		expect(existsSync(join(dir, 'bad', 'mnt', 'broken'))).toBe(false);
	});

>>>>>>> Stashed changes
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
