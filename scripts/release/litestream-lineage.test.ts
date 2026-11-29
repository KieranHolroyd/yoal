import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	BUNDLED_LITESTREAM,
	bundledLitestream,
	ensureLitestreamV5Configs,
	LITESTREAM_CONFIGS,
	MANAGED_MARKER,
	renderLitestreamUnit,
} from './litestream-lineage.ts';

const REPO = resolve(import.meta.dir, '../..');
const unit = (name: string) => readFileSync(join(REPO, 'scripts', 'systemd', name), 'utf8');
const execStart = (body: string) => /^ExecStart=(.*)$/m.exec(body)?.[1];
const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-litestream-lineage-'));
	dirs.push(dir);
	return dir;
};
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('litestream lineage', () => {
	test('the 0.5 lineage runs the release binary through current, with the 0.5 configs', () => {
		expect(execStart(renderLitestreamUnit(unit('yoal-litestream.service'), { bundled: true, optDir: '/opt/yoal' }))).toBe(
			'/opt/yoal/current/litestream/litestream replicate -config /etc/yoal/litestream-v5.yml',
		);
		expect(execStart(renderLitestreamUnit(unit('yoal-litestream-identity.service'), { bundled: true, optDir: '/opt/yoal/' }))).toBe(
			'/opt/yoal/current/litestream/litestream replicate -config /etc/yoal/litestream-identity-v5.yml',
		);
	});

	test('without the bundled binary the unit is the 0.3 one, as before (how a rollback resumes 0.3)', () => {
		const source = unit('yoal-litestream.service');
		expect(renderLitestreamUnit(source, { bundled: false, optDir: '/opt/yoal', systemBin: null })).toBe(source);
		expect(execStart(renderLitestreamUnit(source, { bundled: false, optDir: '/opt/yoal', systemBin: '/usr/bin/litestream' }))).toBe(
			'/usr/bin/litestream replicate -config /etc/yoal/litestream.yml',
		);
	});

	test('the other backup units are left as they are', () => {
		const drill = unit('yoal-restore-drill.service');
		expect(renderLitestreamUnit(drill, { bundled: true, optDir: '/opt/yoal' })).not.toContain('litestream-v5.yml');
	});

	test('bundledLitestream finds the binary at the release root only', () => {
		const release = scratch();
		expect(bundledLitestream(release)).toBeNull();
		mkdirSync(join(release, 'litestream'));
		writeFileSync(join(release, BUNDLED_LITESTREAM), '');
		expect(bundledLitestream(release)).toBe(join(release, 'litestream', 'litestream'));
	});

	test('the shipped 0.5 configs start with the marker, use their own prefix and state dir, and keep 720 h', () => {
		for (const config of LITESTREAM_CONFIGS) {
			const body = readFileSync(join(REPO, 'scripts', config.v5), 'utf8');
			expect(body.startsWith(MANAGED_MARKER)).toBe(true);
			expect(body).toMatch(/^\s+path: yoal\/[a-z-]+-v5$/m);
			expect(body).toMatch(/^\s+meta-path: .*-litestream-v5$/m);
			expect(body).toMatch(/^\s+retention: 720h$/m);
			// 0.5 reads one `replica:`; `replicas:` is deprecated and the 0.3 keys are ignored silently.
			expect(body).not.toMatch(/^\s+replicas:/m);
			expect(body).not.toMatch(/^\s+snapshot-interval:/m);
		}
	});

	test('configs are written when missing, refreshed while managed, and kept once edited', () => {
		const etc = scratch();
		const owned: string[] = [];
		const first = ensureLitestreamV5Configs({ repoDir: REPO, etcDir: etc, own: (path) => owned.push(path) });
		expect(first).toEqual(LITESTREAM_CONFIGS.map((config) => join(etc, config.v5)));
		expect(owned).toHaveLength(2);
		expect(statSync(join(etc, 'litestream-v5.yml')).mode & 0o777).toBe(0o640);
		// Unchanged: nothing to write.
		expect(ensureLitestreamV5Configs({ repoDir: REPO, etcDir: etc })).toEqual([]);
		// A managed file that drifted is replaced.
		writeFileSync(join(etc, 'litestream-v5.yml'), `${MANAGED_MARKER}\nold: true\n`);
		expect(ensureLitestreamV5Configs({ repoDir: REPO, etcDir: etc })).toEqual([join(etc, 'litestream-v5.yml')]);
		// An operator who removed the marker keeps their file.
		writeFileSync(join(etc, 'litestream-v5.yml'), '# mine\ndbs: []\n');
		expect(ensureLitestreamV5Configs({ repoDir: REPO, etcDir: etc })).toEqual([]);
		expect(readFileSync(join(etc, 'litestream-v5.yml'), 'utf8')).toBe('# mine\ndbs: []\n');
	});
});
