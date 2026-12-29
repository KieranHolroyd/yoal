import { chmodSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { BUN_PINNED_VERSION } from '../../../scripts/install/bun.ts';
import { HostRuntime, type HostRuntimeDeps } from './host-runtime.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeBun(path: string, version: string): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, `#!/bin/sh\necho ${version}\n`);
	chmodSync(path, 0o755);
}

function worker(overrides: Partial<HostRuntimeDeps> = {}) {
	const opt = mkdtempSync(join(tmpdir(), 'yoal-worker-'));
	dirs.push(opt);
	const root = join(opt, 'runtime');
	fakeBun(join(root, 'bin', 'bun'), '1.4.0');
	fakeBun(join(root, 'versions', BUN_PINNED_VERSION, 'bun'), BUN_PINNED_VERSION);
	mkdirSync(join(opt, 'current', 'agent'), { recursive: true });
	const commands: string[][] = [];
	const spawn = (argv: string[]) => {
		if (argv[0]?.endsWith('systemd-run')) {
			commands.push(argv);
			return { code: 0, stdout: '' };
		}
		const result = Bun.spawnSync(argv, { stdout: 'pipe' });
		return { code: result.exitCode ?? 1, stdout: new TextDecoder().decode(result.stdout).trim() };
	};
	const logs: string[] = [];
	const runtime = new HostRuntime({
		optDir: opt,
		root,
		stateDir: join(opt, 'state'),
		systemctlPath: '/usr/bin/systemctl',
		updatePending: async () => false,
		run: spawn,
		platform: 'linux',
		arch: 'arm64',
		upgradePackages: async () => ({ status: 'current', checked: [] }),
		log: (_level, message) => logs.push(message),
		...overrides,
	});
	return { opt, root, runtime, commands, logs };
}

describe('worker Bun', () => {
	test('moves the shared Bun forward to the pin, keeps the old one, and restarts agent then helper', async () => {
		const { root, runtime, commands } = worker();
		await runtime.converge();
		expect(readlinkSync(join(root, 'bin', 'bun'))).toBe(join(root, 'versions', BUN_PINNED_VERSION, 'bun'));
		expect(readlinkSync(join(root, 'bin', 'bunx'))).toBe(join(root, 'versions', BUN_PINNED_VERSION, 'bunx'));
		expect(Bun.spawnSync([join(root, 'versions', '1.4.0', 'bun')]).stdout.toString().trim()).toBe('1.4.0');
		expect(commands).toHaveLength(1);
		expect(commands[0]!.at(-1)).toBe(
			'/usr/bin/systemctl restart yoal-agent; /usr/bin/systemctl try-restart yoal-builder yoal-studio; /usr/bin/systemctl restart yoal-helper'
		);
		// Once there, nothing more happens.
		expect(await runtime.convergeBun()).toEqual({ status: 'current', version: BUN_PINNED_VERSION });
	});

	test('waits while a node update waits for its confirm', async () => {
		const { runtime } = worker({ updatePending: async () => true });
		expect(await runtime.convergeBun()).toEqual({ status: 'skipped', reason: 'a node update waits for its confirm' });
	});

	test('never downgrades, and leaves a control-plane host to its release', async () => {
		const newer = worker();
		fakeBun(join(newer.root, 'bin', 'bun'), '9.0.0');
		expect(await newer.runtime.convergeBun()).toEqual({ status: 'current', version: '9.0.0' });

		const control = worker();
		rmSync(join(control.opt, 'current'), { recursive: true });
		mkdirSync(join(control.opt, 'releases', 'r1'), { recursive: true });
		symlinkSync(join(control.opt, 'releases', 'r1'), join(control.opt, 'current'));
		expect((await control.runtime.convergeBun()).status).toBe('skipped');
	});

	test('a failed download is retried no sooner than six hours later', async () => {
		const { root, runtime } = worker({ fetch: (async () => new Response('x', { status: 503 })) as unknown as typeof fetch });
		rmSync(join(root, 'versions', BUN_PINNED_VERSION), { recursive: true });
		expect((await runtime.convergeBun()).status).toBe('failed');
		expect(await runtime.convergeBun()).toEqual({ status: 'skipped', reason: 'the last attempt failed less than six hours ago' });
	});
});
