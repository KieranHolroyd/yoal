import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storagePathProblem, type NodeStorage } from '@yoal/contracts';
import { applyStorage, type CommandResult, type StorageApplyOptions } from './storage-apply.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-storage-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sha = 'a'.repeat(64);

describe('applyStorage', () => {
	let dir: string;
	let calls: string[];
	let active: Set<string>;
	let building: boolean;
	let requested: NodeStorage;
	let options: StorageApplyOptions;
	const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

	beforeEach(() => {
		dir = mkdtempSync(join(root, 'case-'));
		calls = [];
		active = new Set(['yoal-agent.service', 'yoal-builder.service']);
		building = false;
		const oldData = join(dir, 'old');
		mkdirSync(join(oldData, 'releases', sha), { recursive: true });
		mkdirSync(join(oldData, 'sites'));
		writeFileSync(join(oldData, 'releases', sha, 'index.html'), 'hi');
		symlinkSync(join(oldData, 'releases', sha), join(oldData, 'sites', 'prj_1'));
		writeFileSync(join(oldData, 'node.json'), '{}');
		mkdirSync(join(dir, 'etc'));
		writeFileSync(join(dir, 'etc', 'agent.env'), `YOAL_CONTROL_URL=https://c\nYOAL_NODE_TOKEN=t\nYOAL_DATA_DIR=${oldData}\n`);
		requested = { dataDir: null, buildDir: null };
		options = {
			agentEnvFile: join(dir, 'etc', 'agent.env'),
			sharedEnvFile: join(dir, 'etc', 'yoal.env'),
			stateFile: join(dir, 'etc', 'storage.json'),
			systemdDir: join(dir, 'systemd'),
			agentUser: 'yoal',
			agentGroup: 'yoal',
			run: async (cmd) => {
				calls.push(cmd.join(' '));
				if (cmd[0] === 'cp') {
					const proc = Bun.spawnSync({ cmd, stdout: 'pipe', stderr: 'pipe' });
					return { code: proc.exitCode ?? 1, stdout: '', stderr: proc.stderr.toString() };
				}
				if (cmd[0] === 'systemctl' && cmd[1] === 'list-units') return ok(building ? 'yoal-build-bld_1.service loaded active running' : '');
				if (cmd[0] === 'systemctl' && cmd[1] === 'is-active') return { code: active.has(cmd[3]!) ? 0 : 3, stdout: '', stderr: '' };
				if (cmd[0] === 'systemctl' && cmd[1] === 'stop') active.delete(cmd[2]!);
				if (cmd[0] === 'systemctl' && cmd[1] === 'start') active.add(cmd[2]!);
				return ok();
			},
			fetchStorage: async () => requested,
			sleep: async () => undefined,
			now: () => new Date(0),
			log: () => undefined,
			settleMs: 0,
			// Temp dirs live under /tmp on Linux, which the real rules reject; allow only this case.
			pathProblem: (path) => (path.startsWith(`${dir}/`) ? null : storagePathProblem(path)),
		};
	});

	test('rolls back when the agent does not stay up on the new path', async () => {
		const target = join(dir, 'disk', 'yoal');
		requested = { dataDir: target, buildDir: null };
		const before = readFileSync(options.agentEnvFile, 'utf8');
		const run = options.run;
		options.run = async (cmd) => {
			const result = await run(cmd);
			// The agent "crashes" right after starting on the new directory.
			if (cmd[1] === 'start' && cmd[2] === 'yoal-agent.service' && readFileSync(options.agentEnvFile, 'utf8') !== before)
				active.delete('yoal-agent.service');
			return result;
		};
		const status = await applyStorage(options);
		expect(status.status).toBe('failed');
		expect(status.dataDir).toBe(join(dir, 'old'));
		expect(readFileSync(options.agentEnvFile, 'utf8')).toBe(before);
		expect(existsSync(join(options.systemdDir, 'yoal-agent.service.d', 'yoal-storage.conf'))).toBe(false);
		expect(existsSync(target)).toBe(false);
		expect(existsSync(join(dir, 'old', 'releases', sha))).toBe(true);
	});
});
