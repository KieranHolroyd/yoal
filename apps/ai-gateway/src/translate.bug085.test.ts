import { describe, expect, test } from 'bun:test';
import { resolveMediaBytes } from './translate.ts';

/** A chunked body with no Content-Length that yields `chunks` pieces of `chunkSize` bytes and counts pulls. */
function endlessBody(chunkSize: number, chunks: number) {
	const state = { pulled: 0 };
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (state.pulled >= chunks) {
				controller.close();
				return;
			}
			state.pulled += 1;
			controller.enqueue(new Uint8Array(chunkSize));
		},
	});
	return { body, state };
}

describe('resolveMediaBytes', () => {
	test('rejects an oversized chunked body without buffering it all', async () => {
		const { body, state } = endlessBody(1024, 1000);
		const fetchFn = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
		await expect(
			resolveMediaBytes({ url: 'https://example.com/huge.png' }, 4096, fetchFn),
		).rejects.toThrow('External media exceeds 4096 bytes.');
		expect(state.pulled).toBeLessThan(10);
	});

	test('returns the bytes of a body within the cap', async () => {
		const { body } = endlessBody(100, 3);
		const fetchFn = (async () => new Response(body, { status: 200, headers: { 'content-type': 'image/png; x=1' } })) as unknown as typeof fetch;
		const media = await resolveMediaBytes({ url: 'https://example.com/small.png' }, 4096, fetchFn);
		expect(media.bytes.byteLength).toBe(300);
		expect(media.mime).toBe('image/png');
	});
});
