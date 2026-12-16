import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choosePromotion, type ListedRelease, summary } from './promote.ts';

const SIGNED = ['manifest.json', 'manifest.json.sig', 'yoal-x-linux-amd64.tar.gz'];
const release = (tag: string, prerelease: boolean, assets = SIGNED): ListedRelease => ({
	tag,
	draft: false,
	prerelease,
	assets,
	createdAt: '2026-11-07T00:00:00Z',
});

const releases = [
	release('v0.8.2', true),
	release('v0.8.1', true),
	release('v0.8.0', true, ['yoal-x-linux-amd64.tar.gz']),
	release('v0.7.9', false),
	release('cli-v9.9.9', false),
	{ ...release('v0.9.0', true), draft: true },
];

describe('choosePromotion', () => {
	test('defaults to the newest signed canary and lists the canaries stable skips', () => {
		expect(choosePromotion(releases, null)).toEqual({
			ok: true,
			tag: 'v0.8.2',
			version: '0.8.2',
			stable: '0.7.9',
			skipped: ['v0.8.1'],
		});
	});

	test('refuses releases hosts could not install or would ignore', () => {
		expect(choosePromotion(releases, '0.8.0')).toMatchObject({ ok: false, reason: expect.stringMatching(/no signed manifest/) });
		expect(choosePromotion(releases, '0.7.9')).toMatchObject({ ok: false, reason: expect.stringMatching(/already stable/) });
		expect(choosePromotion(releases, '0.9.0')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a published/) });
		expect(choosePromotion(releases, 'latest')).toMatchObject({ ok: false, reason: expect.stringMatching(/not a platform version/) });
	});
});

describe('summary', () => {
	test('is still written in full when the script exits straight after, as on the failure path', () => {
		const dir = mkdtempSync(join(tmpdir(), 'promote-summary-'));
		const path = join(dir, 'summary.md');
		try {
			writeFileSync(path, 'earlier step\n');
			const child = join(dir, 'child.ts');
			writeFileSync(
				child,
				`import { summary } from ${JSON.stringify(join(import.meta.dir, 'promote.ts'))};\nconsole.log = () => {};\nsummary('### Not promoted\\n\\n' + 'x'.repeat(1_000_000));\nprocess.exit(1);\n`,
			);
			const run = Bun.spawnSync([process.execPath, child], {
				env: { ...process.env, GITHUB_STEP_SUMMARY: path },
				stdout: 'ignore',
				stderr: 'ignore',
			});
			expect(run.exitCode).toBe(1);
			expect(readFileSync(path, 'utf8')).toBe(`earlier step\n### Not promoted\n\n${'x'.repeat(1_000_000)}\n`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
