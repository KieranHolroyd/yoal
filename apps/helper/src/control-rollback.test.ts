import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlRollbacker, parseControlRollbackRequest, renderControlRollbackArgv } from './control-rollback.ts';
import { ValidationError } from './validate.ts';

let dir: string;
let calls: string[][];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-helper-control-rollback-'));
	calls = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function release(name: string, version: string): string {
	const path = join(dir, 'releases', name);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, 'meta.json'), JSON.stringify({ version }));
	return path;
}

function rollbacker(code = 0) {
	return new ControlRollbacker({
		systemctlPath: '/usr/bin/systemctl',
		paths: { currentLink: join(dir, 'current'), previousLink: join(dir, 'previous'), updater: '/usr/local/sbin/yoal-update-self' },
		now: () => 1_765_000_000_000,
		exec: async (argv) => {
			calls.push(argv);
			return { code, stdout: '', stderr: code ? 'Failed to start transient service' : '' };
		},
	});
}

describe('control/rollback (D450)', () => {
	test('the body is a version and a database mode, nothing else', () => {
		expect(parseControlRollbackRequest({ toVersion: '0.20.4' })).toEqual({ toVersion: '0.20.4', database: 'keep' });
		expect(parseControlRollbackRequest({ toVersion: '0.20.4-rc.1', database: 'restore' }).database).toBe('restore');
		for (const body of [{ toVersion: '../x' }, { toVersion: '0.20.4', database: 'drop' }, { toVersion: '0.20.4', extra: 1 }, []])
			expect(() => parseControlRollbackRequest(body)).toThrow(ValidationError);
	});

	test('starts the updater in a transient unit with a fixed argv', async () => {
		symlinkSync(release('b', '0.20.5'), join(dir, 'current'));
		symlinkSync(release('a', '0.20.4'), join(dir, 'previous'));
		const result = await rollbacker().rollback({ toVersion: '0.20.4', database: 'restore' });
		expect(result).toEqual({ unit: 'yoal-control-rollback-1765000000', fromVersion: '0.20.5', toVersion: '0.20.4' });
		expect(calls).toEqual([
			renderControlRollbackArgv('/usr/bin/systemd-run', '/usr/local/sbin/yoal-update-self', 'yoal-control-rollback-1765000000', 'restore'),
		]);
		expect(calls[0]!.slice(-4)).toEqual(['rollback', '--trigger', 'dashboard', '--restore-db']);
	});

	test('refuses a host without a release layout, without a previous release, or a different version', async () => {
		await expect(rollbacker().rollback({ toVersion: '0.20.4', database: 'keep' })).rejects.toThrow(/not a control-plane release host/);
		symlinkSync(release('b', '0.20.5'), join(dir, 'current'));
		await expect(rollbacker().rollback({ toVersion: '0.20.4', database: 'keep' })).rejects.toThrow(/no previous release/);
		symlinkSync(release('a', '0.20.3'), join(dir, 'previous'));
		await expect(rollbacker().rollback({ toVersion: '0.20.4', database: 'keep' })).rejects.toThrow(/previous release is 0.20.3/);
		expect(calls).toEqual([]);
	});

	test('a systemd-run failure is reported', async () => {
		symlinkSync(release('b', '0.20.5'), join(dir, 'current'));
		symlinkSync(release('a', '0.20.4'), join(dir, 'previous'));
		await expect(rollbacker(1).rollback({ toVersion: '0.20.4', database: 'keep' })).rejects.toThrow(/systemd-run exited 1/);
	});
});
