import { describe, expect, test } from 'bun:test';
import { readBoundedText } from './bounded-body.ts';

/** A chunked body: a stream with no Content-Length, so the cap must hold while reading. */
function chunked(chunks: string[]): Request {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
	return new Request('http://localhost/hook', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
}

describe('readBoundedText', () => {
	test('returns the whole body when it is within the limit', async () => {
		expect(await readBoundedText(chunked(['hello ', 'world']), 64)).toBe('hello world');
	});

	test('accepts a body exactly at the limit', async () => {
		expect(await readBoundedText(chunked(['abcd']), 4)).toBe('abcd');
	});

	test('returns null once a chunked body crosses the limit, without reading it all', async () => {
		let pulled = 0;
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				// Endless stream: only the cap can end it.
				controller.enqueue(encoder.encode('x'.repeat(10)));
			},
		});
		const request = new Request('http://localhost/hook', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
		expect(await readBoundedText(request, 25)).toBeNull();
		expect(pulled).toBeLessThan(10);
	});

	test('an empty body reads as an empty string', async () => {
		expect(await readBoundedText(new Request('http://localhost/hook', { method: 'POST' }), 16)).toBe('');
	});
});

describe('readBoundedText with a declared Content-Length', () => {
	function withLength(chunks: string[], length: string): Request {
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		});
		return new Request('http://localhost/hook', {
			method: 'POST',
			body: stream,
			duplex: 'half',
			headers: { 'content-length': length },
		} as RequestInit);
	}

	test('decodes a correctly sized body', async () => {
		expect(await readBoundedText(withLength(['hello ', 'world'], '11'), 64)).toBe('hello world');
	});

	test('a Content-Length that is too small still returns the whole body', async () => {
		expect(await readBoundedText(withLength(['hello ', 'world'], '3'), 64)).toBe('hello world');
	});

	test('a Content-Length that is too large still decodes only the bytes read', async () => {
		expect(await readBoundedText(withLength(['abc'], '60'), 64)).toBe('abc');
	});

	test('a body longer than the limit is refused even when Content-Length is within it', async () => {
		expect(await readBoundedText(withLength(['abcdef'], '4'), 4)).toBeNull();
	});

	test('multi-byte characters survive a growth copy', async () => {
		const text = 'héllo wörld ✓'.repeat(20);
		expect(await readBoundedText(withLength([text.slice(0, 7), text.slice(7)], '4'), 1024)).toBe(text);
	});
});
