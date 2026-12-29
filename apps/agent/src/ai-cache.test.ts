import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiModelCache } from './ai-cache.ts';

const dirs: string[] = [];
function tempDir(): string {
	const d = mkdtempSync(join(tmpdir(), 'yoal-ai-cache-'));
	dirs.push(d);
	return d;
}

afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('AiModelCache (AI6)', () => {
	test('downloads, verifies SHA-256, writes yoal-task.json, caches hits and prunes LRU', async () => {
		const rootDir = tempDir();
		const payloadA = Buffer.from('fake-onnx-model-weights-A');
		const shaA = createHash('sha256').update(payloadA).digest('hex');
		const payloadB = Buffer.from('fake-onnx-model-weights-B-larger-payload');
		const shaB = createHash('sha256').update(payloadB).digest('hex');

		let fetchCount = 0;
		const mockFetch = (async (url: string | URL) => {
			fetchCount++;
			const u = String(url);
			if (u.endsWith('/a.onnx')) return new Response(payloadA, { status: 200 });
			if (u.endsWith('/b.onnx')) return new Response(payloadB, { status: 200 });
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const cache = new AiModelCache({ rootDir, maxBytes: 80, fetchFn: mockFetch });
		const hashA = 'a'.repeat(64);
		const hashB = 'b'.repeat(64);

		const dirA = await cache.ensureCached(
			hashA,
			{
				kind: 'hf',
				repo: 'org/model-a',
				revision: '1'.repeat(40),
				files: [{ path: 'onnx/a.onnx', sha256: shaA, bytes: payloadA.length }],
			},
			{ head: 'classify-image', modelFile: 'onnx/a.onnx' },
		);
		expect(fetchCount).toBe(1);
		expect(readFileSync(join(dirA, 'onnx/a.onnx'))).toEqual(payloadA);
		expect(JSON.parse(readFileSync(join(dirA, 'yoal-task.json'), 'utf8')).head).toBe('classify-image');

		// Second call is a cache hit — zero network fetches
		await cache.ensureCached(hashA, {
			kind: 'hf',
			repo: 'org/model-a',
			revision: '1'.repeat(40),
			files: [{ path: 'onnx/a.onnx', sha256: shaA, bytes: payloadA.length }],
		});
		expect(fetchCount).toBe(1);

		// Add model B and prune LRU while keeping hashB active -> hashA evicted
		await Bun.sleep(5);
		await cache.ensureCached(hashB, {
			kind: 'url',
			files: [{ path: 'b.onnx', sha256: shaB, bytes: payloadB.length, url: 'https://example.com/b.onnx' }],
		});
		expect((await cache.listEntries()).length).toBe(2);

		const evicted = await cache.pruneLru(new Set([hashB]));
		expect(evicted).toEqual([hashA]);
		expect((await cache.listEntries()).map((e) => e.manifestHash)).toEqual([hashB]);
	});

	test('writes a body that arrives in many chunks in order, and cleans up when it breaks off', async () => {
		const rootDir = tempDir();
		const chunks = Array.from({ length: 40 }, (_, i) => Buffer.alloc(50_000, i));
		const whole = Buffer.concat(chunks);
		const sha256 = createHash('sha256').update(whole).digest('hex');
		const body = (breakAt?: number) => {
			let next = 0;
			return new ReadableStream<Uint8Array>({
				pull(controller) {
					if (next === breakAt) return controller.error(new Error('connection reset'));
					const chunk = chunks[next++];
					if (chunk) controller.enqueue(chunk);
					else controller.close();
				},
			});
		};
		const source = {
			kind: 'hf' as const,
			repo: 'org/model',
			revision: '1'.repeat(40),
			files: [{ path: 'm.gguf', sha256, bytes: whole.length }],
		};
		const cacheWith = (breakAt?: number) =>
			new AiModelCache({ rootDir, fetchFn: (async () => new Response(body(breakAt))) as unknown as typeof fetch });

		await expect(cacheWith(7).ensureCached('c'.repeat(64), source)).rejects.toThrow('connection reset');
		expect(await cacheWith().listEntries()).toEqual([]);
		const dir = await cacheWith().ensureCached('c'.repeat(64), source);
		expect(readFileSync(join(dir, 'm.gguf')).equals(whole)).toBe(true);
	});

	test('fails closed and cleans up staging directory on SHA-256 mismatch', async () => {
		const rootDir = tempDir();
		const mockFetch = (async () => new Response(Buffer.from('corrupted-bytes'), { status: 200 })) as unknown as typeof fetch;
		const cache = new AiModelCache({ rootDir, fetchFn: mockFetch });
		const hash = 'c'.repeat(64);

		await expect(
			cache.ensureCached(hash, {
				kind: 'url',
				files: [{ path: 'model.onnx', sha256: '0'.repeat(64), bytes: 15, url: 'https://example.com/m.onnx' }],
			}),
		).rejects.toThrow(/SHA-256 mismatch/i);
		expect(await cache.listEntries()).toEqual([]);
	});
	test('leaves the cache world-readable under the agent umask, and repairs entries on a hit', async () => {
		// The agent runs with UMask=0007 and model containers run under `UserNS=auto`, as a uid that
		// is neither the owner nor in the group: without an explicit chmod the weights are unreadable.
		const rootDir = tempDir();
		const payload = Buffer.from('fake-kokoro-weights');
		const sha = createHash('sha256').update(payload).digest('hex');
		const mockFetch = (async () => new Response(payload, { status: 200 })) as unknown as typeof fetch;
		const cache = new AiModelCache({ rootDir: join(rootDir, 'models'), fetchFn: mockFetch });
		const hash = 'c'.repeat(64);
		const source = {
			kind: 'url' as const,
			files: [{ path: 'nested/kokoro.onnx', sha256: sha, bytes: payload.length, url: 'https://x/kokoro.onnx' }],
		};
		const mode = (p: string) => statSync(p).mode & 0o777;

		const previous = process.umask(0o007);
		try {
			const dir = await cache.ensureCached(hash, source, { head: 'speak' });
			expect(mode(join(rootDir, 'models'))).toBe(0o755);
			expect(mode(dir)).toBe(0o755);
			expect(mode(join(dir, 'nested'))).toBe(0o755);
			expect(mode(join(dir, 'nested/kokoro.onnx'))).toBe(0o644);
			expect(mode(join(dir, 'yoal-task.json'))).toBe(0o644);
			expect(mode(join(dir, '.yoal-complete.json'))).toBe(0o644);

			// Entries written by an older agent (0750/0640) are repaired on the next hit.
			chmodSync(join(rootDir, 'models'), 0o750);
			chmodSync(dir, 0o750);
			chmodSync(join(dir, 'nested'), 0o750);
			chmodSync(join(dir, 'nested/kokoro.onnx'), 0o640);
			await cache.ensureCached(hash, source);
			expect(mode(join(rootDir, 'models'))).toBe(0o755);
			expect(mode(dir)).toBe(0o755);
			expect(mode(join(dir, 'nested'))).toBe(0o755);
			expect(mode(join(dir, 'nested/kokoro.onnx'))).toBe(0o644);
		} finally {
			process.umask(previous);
		}
	});
});
