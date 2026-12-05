import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MANIFEST_SCHEMA, signManifest, type ReleaseManifest } from '../update-self/signing.ts';
import { tryInstallSignedArtifact } from './artifact.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const trusted = () => new Map([['test-key', publicKey]]);

function tarGz(files: Record<string, string>): Uint8Array {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-art-tar-'));
	try {
		for (const [rel, content] of Object.entries(files)) {
			const full = join(dir, rel);
			mkdirSync(join(full, '..'), { recursive: true });
			writeFileSync(full, content);
		}
		const out = join(dir, 'bundle.tar.gz');
		const names = Object.keys(files).map((k) => k.split('/')[0]!);
		const unique = [...new Set(names)];
		const res = Bun.spawnSync({ cmd: ['tar', '-czf', out, '-C', dir, ...unique], stdout: 'pipe', stderr: 'pipe' });
		if (res.exitCode !== 0) throw new Error(new TextDecoder().decode(res.stderr));
		return new Uint8Array(readFileSync(out));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeSignedRelease(input: {
	version?: string;
	repo?: string;
	fullBytes?: Uint8Array;
	workerBytes?: Uint8Array;
	tamperSig?: boolean;
}) {
	const version = input.version ?? '0.18.0';
	const repo = input.repo ?? 'KieranHolroyd/yoal';
	const fullBytes = input.fullBytes ?? new Uint8Array(0);
	const workerBytes = input.workerBytes ?? new Uint8Array(0);
	const manifest: ReleaseManifest = {
		schema: MANIFEST_SCHEMA,
		version,
		commit: 'a'.repeat(40),
		repo,
		channel: 'stable',
		createdAt: '2026-12-01T00:00:00.000Z',
		updaterVersion: '2.1.0',
		minUpdater: null,
		hookProtocol: 1,
		artifacts: {
			'linux-amd64': {
				file: `yoal-${version}-linux-amd64.tar.gz`,
				sha256: createHash('sha256').update(fullBytes).digest('hex'),
				size: fullBytes.byteLength,
			},
		},
		nodeArtifacts: {
			'linux-amd64': {
				file: `yoal-node-${version}-linux-amd64.tar.gz`,
				sha256: createHash('sha256').update(workerBytes).digest('hex'),
				size: workerBytes.byteLength,
			},
		},
	};
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
	let signature = signManifest(manifestBytes, privatePem);
	if (input.tamperSig) signature = Buffer.alloc(64, 1).toString('base64');
	const map = new Map<string, Uint8Array>([
		[`https://github.com/${repo}/releases/download/v${version}/manifest.json`, manifestBytes],
		[`https://github.com/${repo}/releases/download/v${version}/manifest.json.sig`, new TextEncoder().encode(signature)],
		[`https://github.com/${repo}/releases/download/v${version}/yoal-${version}-linux-amd64.tar.gz`, fullBytes],
		[`https://github.com/${repo}/releases/download/v${version}/yoal-node-${version}-linux-amd64.tar.gz`, workerBytes],
	]);
	const fakeFetch = (async (url: string | URL | Request) => {
		const key = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
		const body = map.get(key);
		if (!body) return new Response('not found', { status: 404 });
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(body);
				controller.close();
			},
		});
		return new Response(stream, { status: 200 });
	}) as unknown as typeof fetch;
	return { fakeFetch, manifest };
}

describe('tryInstallSignedArtifact', () => {
	test('returns null when no signed release exists (404), allowing source fallback', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-art-404-'));
		try {
			const res = await tryInstallSignedArtifact({
				repo: 'KieranHolroyd/yoal',
				version: '0.18.0',
				scope: 'full',
				dest: join(dir, 'release'),
				bunBin: process.execPath,
				platform: 'linux-amd64',
				trustedKeys: trusted,
				fetch: (async () => new Response('missing', { status: 404 })) as unknown as typeof fetch,
			});
			expect(res).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('installs a signed full release without building from source', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-art-full-'));
		try {
			const archive = tarGz({
				'repo/apps/control-plane/build/index.js': 'export default {};\n',
				'agent/yoal-agent': '#!/bin/sh\necho agent\n',
				'helper/yoal-helper': '#!/bin/sh\necho helper\n',
				'cli/yoal.js': 'console.log("cli");\n',
				'updater/yoal-updated': '#!/bin/sh\necho 2.1.0+abc\n',
			});
			const { fakeFetch } = makeSignedRelease({ fullBytes: archive });
			const dest = join(dir, 'release');
			const installed = await tryInstallSignedArtifact({
				repo: 'KieranHolroyd/yoal',
				version: '0.18.0',
				scope: 'full',
				dest,
				bunBin: process.execPath,
				platform: 'linux-amd64',
				trustedKeys: trusted,
				fetch: fakeFetch,
			});
			expect(installed?.version).toBe('0.18.0');
			expect(installed?.commit).toBe('a'.repeat(40));
			expect(existsSync(join(dest, 'repo', 'apps', 'control-plane', 'build', 'index.js'))).toBe(true);
			expect(existsSync(join(dest, 'agent', 'yoal-agent'))).toBe(true);
			expect(existsSync(join(dest, 'agent', 'yoal-builder'))).toBe(true);
			expect(existsSync(join(dest, 'helper', 'yoal-helper'))).toBe(true);
			expect(existsSync(join(dest, 'updater', 'yoal-updated'))).toBe(true);
			expect(existsSync(join(dest, 'runtime', 'bun'))).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('installs a signed worker node bundle (agent + helper only)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-art-worker-'));
		try {
			const archive = tarGz({
				'yoal-agent': '#!/bin/sh\necho agent\n',
				'yoal-helper': '#!/bin/sh\necho helper\n',
			});
			const { fakeFetch } = makeSignedRelease({ workerBytes: archive });
			const dest = join(dir, 'release');
			const installed = await tryInstallSignedArtifact({
				repo: 'KieranHolroyd/yoal',
				version: '0.18.0',
				scope: 'worker',
				dest,
				bunBin: process.execPath,
				platform: 'linux-amd64',
				trustedKeys: trusted,
				fetch: fakeFetch,
			});
			expect(installed?.tag).toBe('v0.18.0');
			expect(readFileSync(join(dest, 'agent', 'yoal-agent'), 'utf8')).toContain('agent');
			expect(readFileSync(join(dest, 'helper', 'yoal-helper'), 'utf8')).toContain('helper');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('refuses an untrusted manifest signature instead of falling back silently', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-art-bad-sig-'));
		try {
			const archive = tarGz({ 'yoal-agent': 'a', 'yoal-helper': 'b' });
			const { fakeFetch } = makeSignedRelease({ workerBytes: archive, tamperSig: true });
			await expect(
				tryInstallSignedArtifact({
					repo: 'KieranHolroyd/yoal',
					version: '0.18.0',
					scope: 'worker',
					dest: join(dir, 'release'),
					bunBin: process.execPath,
					platform: 'linux-amd64',
					trustedKeys: trusted,
					fetch: fakeFetch,
				}),
			).rejects.toThrow(/not trusted/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('refuses a worker bundle with unexpected extra files', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-art-extra-'));
		try {
			const archive = tarGz({ 'yoal-agent': 'a', 'yoal-helper': 'b', 'surprise': 'c' });
			const { fakeFetch } = makeSignedRelease({ workerBytes: archive });
			await expect(
				tryInstallSignedArtifact({
					repo: 'KieranHolroyd/yoal',
					version: '0.18.0',
					scope: 'worker',
					dest: join(dir, 'release'),
					bunBin: process.execPath,
					platform: 'linux-amd64',
					trustedKeys: trusted,
					fetch: fakeFetch,
				}),
			).rejects.toThrow(/must contain exactly/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
