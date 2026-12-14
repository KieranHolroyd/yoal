import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePlatformConfigRequest, type PlatformConfigStatus } from '../../packages/contracts/src/platform-config.ts';
import { parseEnvFile } from '../install/env-file.ts';
import { controlPlaneStartOrder, isControlStandbyEnv } from '../install/ha-flags.ts';
import { CONTROL_FOLLOW_UNIT } from '../systemd/control-follow.ts';
import { CONTROL_PLANE, LITESTREAM_UNIT, PlatformConfigHelper, prePromoteBackupPath, promotedControlEnv, type Host, type Layout } from './helper.ts';

/** H40/H41 (D303, D304): the root helper's `control-promote` and the installer's standby order. */

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture(options: { env?: string; litestreamUnit?: boolean; followerStays?: boolean; healthy?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-control-promote-'));
	dirs.push(dir);
	const systemdDir = join(dir, 'systemd');
	mkdirSync(systemdDir);
	if (options.litestreamUnit) writeFileSync(join(systemdDir, LITESTREAM_UNIT), '[Unit]\n');
	const envFile = join(dir, 'yoal.env');
	writeFileSync(
		envFile,
		options.env ?? 'YOAL_CONTROL_ROLE=standby\nYOAL_FEATURE_CONTROL_STANDBY=1\nYOAL_NODE_ID=nod_b\nYOAL_PLATFORM_ORIGIN=https://control.test\n',
	);
	const commands: string[][] = [];
	const statuses: PlatformConfigStatus[] = [];
	const host: Host = {
		run: (cmd) => {
			commands.push(cmd);
			if (cmd[1] === 'is-active') return { code: options.followerStays ? 0 : 3, stdout: options.followerStays ? 'active\n' : 'inactive\n', stderr: '' };
			return { code: 0, stdout: '', stderr: '' };
		},
		log: () => undefined,
		sleep: async () => undefined,
		download: async () => new Uint8Array(),
		controlPlaneHealthy: async () => options.healthy ?? true,
		platformAnswers: async () => true,
		writeStatus: (status) => void statuses.push(status),
		chownRootYoal: () => undefined,
	};
	const layout: Layout = {
		envFile,
		systemdDir,
		sbinDir: join(dir, 'sbin'),
		optDir: join(dir, 'opt'),
		sourceDir: dir,
		bunBin: process.execPath,
		litestreamBin: join(dir, 'litestream'),
		litestreamConfig: join(dir, 'litestream.yml'),
		drillDir: join(dir, 'drill'),
		requestFile: join(dir, 'request.json'),
	};
	return { dir, envFile, commands, statuses, helper: new PlatformConfigHelper(layout, host) };
}

function request(extra: Record<string, unknown> = {}) {
	const parsed = parsePlatformConfigRequest({
		id: 'cfg_promote_0001',
		requestedAt: new Date().toISOString(),
		by: 'system',
		action: 'control-promote',
		nodeId: 'nod_b',
		epoch: 8,
		...extra,
	});
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.request;
}

describe('control-promote request (contract)', () => {
	test('accepts a node id and a positive epoch, and nothing else', () => {
		expect(request()).toMatchObject({ action: 'control-promote', nodeId: 'nod_b', epoch: 8 });
		const base = { id: 'cfg_promote_0001', requestedAt: new Date().toISOString(), by: 'system', action: 'control-promote' };
		expect(parsePlatformConfigRequest({ ...base, nodeId: 'nod_b', epoch: 0 }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, nodeId: 'nod_b', epoch: 1.5 }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, nodeId: '../etc', epoch: 3 }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, nodeId: 'x'.repeat(65), epoch: 3 }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, epoch: 3 }).ok).toBe(false);
	});
});

describe('the env rewrite', () => {
	test('sets YOAL_CONTROL_ROLE=primary and keeps every other key', () => {
		const before = parseEnvFile('YOAL_CONTROL_ROLE=standby\nYOAL_NODE_ID=nod_b\nR2_BUCKET=b\n');
		const { env, changed } = promotedControlEnv(before);
		expect(changed).toBe(true);
		expect(Object.fromEntries(env)).toEqual({ YOAL_CONTROL_ROLE: 'primary', YOAL_NODE_ID: 'nod_b', R2_BUCKET: 'b' });
		// The input is not mutated, and an already-primary file is unchanged.
		expect(before.get('YOAL_CONTROL_ROLE')).toBe('standby');
		expect(promotedControlEnv(parseEnvFile('YOAL_CONTROL_ROLE=primary\n')).changed).toBe(false);
	});

	test('the backup name carries a sortable UTC timestamp', () => {
		expect(prePromoteBackupPath('/etc/yoal/yoal.env', new Date('2026-12-11T10:15:00.123Z'))).toBe('/etc/yoal/yoal.env.pre-promote-20261211T101500Z');
	});
});

describe('PlatformConfigHelper control-promote (H40, D303)', () => {
	test('stops the follower, rewrites the role with a backup, restarts the control plane, then turns replication on', async () => {
		const { dir, envFile, commands, helper } = fixture({ litestreamUnit: true });
		const status = await helper.apply(request());
		expect(status.outcome).toBe('applied');
		expect(status.changed).toEqual(['YOAL_CONTROL_ROLE']);
		const env = parseEnvFile(readFileSync(envFile, 'utf8'));
		expect(env.get('YOAL_CONTROL_ROLE')).toBe('primary');
		expect(env.get('YOAL_NODE_ID')).toBe('nod_b');
		expect(env.get('YOAL_PLATFORM_ORIGIN')).toBe('https://control.test');
		const backups = readdirSync(dir).filter((name) => name.startsWith('yoal.env.pre-promote-'));
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(dir, backups[0]!), 'utf8')).toContain('YOAL_CONTROL_ROLE=standby');
		expect(existsSync(`${envFile}.tmp`)).toBe(false);
		const order = commands.map((cmd) => cmd.join(' '));
		const stop = order.indexOf(`systemctl disable --now ${CONTROL_FOLLOW_UNIT}`);
		const restart = order.indexOf(`systemctl restart ${CONTROL_PLANE}`);
		const replicate = order.indexOf(`systemctl enable --now ${LITESTREAM_UNIT}`);
		expect(stop).toBeGreaterThanOrEqual(0);
		expect(restart).toBeGreaterThan(stop);
		expect(replicate).toBeGreaterThan(restart);
	});

	test('refuses to restart while the follower is still running', async () => {
		const { envFile, commands, helper } = fixture({ followerStays: true });
		const status = await helper.apply(request());
		expect(status.outcome).toBe('error');
		expect(parseEnvFile(readFileSync(envFile, 'utf8')).get('YOAL_CONTROL_ROLE')).toBe('standby');
		expect(commands.some((cmd) => cmd[1] === 'restart')).toBe(false);
	});

	test('refuses a request naming another node', async () => {
		const { envFile, commands, helper } = fixture();
		const status = await helper.apply(request({ nodeId: 'nod_c' }));
		expect(status.outcome).toBe('rejected');
		expect(commands).toEqual([]);
		expect(parseEnvFile(readFileSync(envFile, 'utf8')).get('YOAL_CONTROL_ROLE')).toBe('standby');
	});

	test('an env that already says primary is not rewritten, but the restart still happens; no Litestream unit, no replication step', async () => {
		const { dir, commands, helper } = fixture({ env: 'YOAL_CONTROL_ROLE=primary\nYOAL_NODE_ID=nod_b\n' });
		const status = await helper.apply(request());
		expect(status.outcome).toBe('applied');
		expect(status.changed).toEqual([]);
		expect(readdirSync(dir).some((name) => name.startsWith('yoal.env.pre-promote-'))).toBe(false);
		expect(commands.some((cmd) => cmd.join(' ') === `systemctl restart ${CONTROL_PLANE}`)).toBe(true);
		expect(commands.some((cmd) => cmd.includes(LITESTREAM_UNIT))).toBe(false);
	});

	test('a control plane that does not come back is reported, never reverted to the follower', async () => {
		const { envFile, commands, helper } = fixture({ healthy: false });
		const status = await helper.apply(request());
		expect(status.outcome).toBe('error');
		expect(parseEnvFile(readFileSync(envFile, 'utf8')).get('YOAL_CONTROL_ROLE')).toBe('primary');
		expect(commands.some((cmd) => cmd.join(' ').startsWith(`systemctl enable --now ${CONTROL_FOLLOW_UNIT}`))).toBe(false);
	});
});

describe('install.sh --control-standby start order (H41, D304)', () => {
	test('the follower is enabled and started before the control plane on a standby only', () => {
		const units = { followUnit: CONTROL_FOLLOW_UNIT, controlUnit: 'yoal-control-plane.service' };
		expect(controlPlaneStartOrder({ standby: true, ...units })).toEqual([CONTROL_FOLLOW_UNIT, 'yoal-control-plane.service']);
		expect(controlPlaneStartOrder({ standby: false, ...units })).toEqual(['yoal-control-plane.service']);
		expect(isControlStandbyEnv(parseEnvFile('YOAL_CONTROL_ROLE=standby\n'))).toBe(true);
		expect(isControlStandbyEnv(parseEnvFile('YOAL_CONTROL_ROLE=primary\n'))).toBe(false);
		expect(isControlStandbyEnv(new Map())).toBe(false);
	});
});
