import { describe, expect, test } from 'bun:test';
import {
	BUILD_INACCESSIBLE_PATHS,
	BuildValidationError,
	gitAuthEnv,
	gitSshEnv,
	redactSecret,
	systemdRunArgs,
} from './command.ts';

describe('clone credentials', () => {
	const hosts = ['github.com'];

	test('never sends the token to another host, scheme or a URL with its own credentials', () => {
		expect(gitAuthEnv('https://attacker.example/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com.attacker.example/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com:8443/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('http://github.com/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('git@github.com:acme/app.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://me:pw@github.com/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com/acme/app.git', null, hosts)).toEqual({});
		expect(gitAuthEnv('https://git.corp:8443/x.git', 'tok', ['git.corp:8443']).GIT_CONFIG_KEY_0).toBe(
			'http.https://git.corp:8443/.extraHeader',
		);
	});

	test('redacts a token from git output', () => {
		expect(redactSecret('fatal: https://x-access-token:secret@github.com/x failed secret', 'secret')).toBe(
			'fatal: https://***@github.com/x failed ***',
		);
	});
});

describe('SSH deploy key', () => {
	const ssh = { keyPath: '/etc/yoal/git-deploy-key', knownHostsPath: null, fallbackKnownHostsPath: '/var/lib/yoal-builder/known_hosts' };

	test('never applies to other URLs or without a key, and refuses shell syntax in paths', () => {
		expect(gitSshEnv('https://github.com/acme/app.git', ssh)).toEqual({});
		expect(gitSshEnv('git@github.com:acme/app.git', { ...ssh, keyPath: null })).toEqual({});
		expect(() => gitSshEnv('git@github.com:acme/app.git', { ...ssh, fallbackKnownHostsPath: "/tmp/b'; touch /x'" })).toThrow(
			BuildValidationError,
		);
	});
});

describe('systemd sandbox cache bind mount', () => {
	const base = {
		workDir: '/var/lib/yoal-builder/build-123',
		writableDir: '/var/lib/yoal-builder/build-123',
		command: 'bun install && bun run build',
		user: 'yoal-build',
		unit: 'yoal-build-1',
	};

	test('keeps all existing filesystem restrictions and adds only the one BindPaths mount', () => {
		const withoutCache = systemdRunArgs(base);
		const withCache = systemdRunArgs({
			...base,
			cacheMount: {
				source: '/var/lib/yoal-builder/caches/prj_1-abc/trusted/bun/data',
				target: '/var/lib/yoal-builder/build-123/.home/.bun/install/cache',
			},
		});

		const added = withCache.filter((arg) => !withoutCache.includes(arg));
		expect(added).toEqual([
			'--property=BindPaths=/var/lib/yoal-builder/caches/prj_1-abc/trusted/bun/data:/var/lib/yoal-builder/build-123/.home/.bun/install/cache',
		]);
		expect(withCache).toContain('--property=ProtectSystem=strict');
		expect(withCache).toContain('--property=ReadWritePaths=/var/lib/yoal-builder/build-123');
		expect(withCache).toContain(
			`--property=InaccessiblePaths=${BUILD_INACCESSIBLE_PATHS.map((p) => `-${p}`).join(' ')}`,
		);
		expect(withCache).toContain('--property=NoNewPrivileges=yes');
		expect(withCache).toContain('--property=CapabilityBoundingSet=');
	});

	test('supports BindReadOnlyPaths when readOnly is true and rejects unsafe mount paths', () => {
		const ro = systemdRunArgs({
			...base,
			cacheMount: {
				source: '/var/lib/yoal-builder/caches/prj_1-abc/trusted/npm/data',
				target: '/var/lib/yoal-builder/build-123/.home/.npm',
				readOnly: true,
			},
		});
		expect(ro).toContain(
			'--property=BindReadOnlyPaths=/var/lib/yoal-builder/caches/prj_1-abc/trusted/npm/data:/var/lib/yoal-builder/build-123/.home/.npm',
		);

		for (const bad of ['relative/path', '/tmp/a:b', '/tmp/a b', '/tmp/../etc', '/tmp/a\0b']) {
			expect(() =>
				systemdRunArgs({ ...base, cacheMount: { source: bad, target: '/var/lib/yoal-builder/build-123/.home/.npm' } }),
			).toThrow(BuildValidationError);
			expect(() =>
				systemdRunArgs({ ...base, cacheMount: { source: '/var/lib/yoal-builder/caches/ok', target: bad } }),
			).toThrow(BuildValidationError);
		}
	});
});
