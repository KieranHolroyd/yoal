import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandResult, KeepalivedManager } from './keepalived.ts';

const state = {
	instance: 'YOAL',
	state: 'BACKUP',
	interface: 'eth0',
	virtualRouterId: 7,
	priority: 150,
	advertInterval: 1,
	localAddress: '10.0.0.2',
	unicastPeers: ['10.0.0.3'],
	virtualAddress: '10.0.0.100',
	authPass: 'secret1',
};

describe('KeepalivedManager.configure reload retry', () => {
	test('retries the reload on the next configure after a failed reload', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'keepalived-test-'));
		try {
			const argvs: string[][] = [];
			let reloads = 0;
			const manager = new KeepalivedManager({
				paths: { configPath: join(dir, 'keepalived.conf'), systemctlPath: 'systemctl', ipPath: 'ip' },
				runner: async (argv): Promise<CommandResult> => {
					argvs.push(argv);
					if (argv.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' };
					if (argv.includes('reload')) {
						reloads += 1;
						// First reload fails (unit busy), the retry succeeds.
						return reloads === 1 ? { code: 1, stdout: '', stderr: 'unit busy' } : { code: 0, stdout: '', stderr: '' };
					}
					return { code: 0, stdout: '', stderr: '' };
				},
			});

			await expect(manager.configure(state)).rejects.toThrow('could not reload');
			// Same desired state: the file already matches, but keepalived never loaded it.
			await manager.configure(state);
			expect(reloads).toBe(2);

			// Once a reload has succeeded, an unchanged configure does not reload again.
			await manager.configure(state);
			expect(reloads).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
