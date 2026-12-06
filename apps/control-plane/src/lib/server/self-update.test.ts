import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'yoal-update-log-'));
const logFile = join(dir, 'update.log');
process.env.YOAL_UPDATE_LOG_FILE = logFile;
const channelFile = join(dir, 'channel');
process.env.YOAL_UPDATE_CHANNEL_FILE = channelFile;
const requestFile = join(dir, 'request');
process.env.YOAL_UPDATE_REQUEST_FILE = requestFile;
// `version.ts` reads the build-time constant at module load.
(globalThis as { __YOAL_VERSION__?: string }).__YOAL_VERSION__ = '0.0.0';
const { approvalsFromForm, latestVersion, requestUpdate } = await import('./self-update.js');

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('release channels', () => {
	const signed = (version: string, prerelease: boolean) => ({
		tag_name: `v${version}`,
		draft: false,
		prerelease,
		assets: [{ name: 'manifest.json' }, { name: 'manifest.json.sig' }]
	});
	const source = { repo: 'owner/yoal', ref: 'main' };
	const realFetch = globalThis.fetch;

	function serve(releases: unknown[], version = '0.9.0') {
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes('/releases')) return Response.json(releases);
			return new Response(`${version}\n`);
		}) as typeof fetch;
	}
	afterAll(() => (globalThis.fetch = realFetch));

	test('canary sees prereleases; stable only promoted releases', async () => {
		serve([signed('0.3.0', true), signed('0.2.0', false), signed('0.1.0', false)]);
		const canary = await latestVersion(source, { force: true, channel: 'canary' });
		const stable = await latestVersion(source, { force: true, channel: 'stable' });
		expect(canary).toMatchObject({ ok: true, version: '0.3.0' });
		expect(stable).toMatchObject({ ok: true, version: '0.2.0' });
	});

	test('a stable source build reports the newest stable tag, never the branch VERSION', async () => {
		serve([signed('0.3.0', true), signed('0.2.0', false)], '0.9.0');
		expect(
			await latestVersion(source, { force: true, channel: 'stable', method: 'build' })
		).toMatchObject({ ok: true, version: '0.2.0' });
		expect(
			await latestVersion(source, { force: true, channel: 'canary', method: 'build' })
		).toMatchObject({ ok: true, version: '0.9.0' });
	});
});

describe('approving destructive migrations', () => {
	const sha = 'c'.repeat(64);
	const reported = {
		version: '0.11.8',
		migrations: [
			{
				id: '0074_pipelines_phase2.sql',
				sha256: sha,
				statements: [{ line: 33, statement: 'DROP TABLE' }],
				sql: 'DROP TABLE x;',
				truncated: false
			}
		]
	};

	test('accepts only migrations the updater reported, with the same SQL hash', () => {
		expect(approvalsFromForm([], undefined)).toEqual([]);
		expect(approvalsFromForm([`0074_pipelines_phase2.sql ${sha}`], reported)).toEqual([
			{ id: '0074_pipelines_phase2.sql', sha256: sha }
		]);
		expect(approvalsFromForm([`0074_pipelines_phase2.sql ${'d'.repeat(64)}`], reported)).toBeNull();
		expect(approvalsFromForm([`0099_other.sql ${sha}`], reported)).toBeNull();
		expect(approvalsFromForm([`0074_pipelines_phase2.sql ${sha}`], undefined)).toBeNull();
	});

	test('the approval travels with its request only', () => {
		const principal = { kind: 'user', userId: 'u1' } as Parameters<typeof requestUpdate>[0];
		requestUpdate(principal, '0.11.8', 'download', 'stable', [
			{ id: '0074_pipelines_phase2.sql', sha256: sha }
		]);
		expect(readFileSync(`${requestFile}.approve`, 'utf8')).toBe(
			`0074_pipelines_phase2.sql ${sha}\n`
		);
		requestUpdate(principal, '0.11.8', 'download', 'stable');
		expect(existsSync(`${requestFile}.approve`)).toBe(false);
	});
});
