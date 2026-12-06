import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
});
