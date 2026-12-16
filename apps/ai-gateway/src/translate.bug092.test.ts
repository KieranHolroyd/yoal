import { describe, expect, test } from 'bun:test';
import { meterOpenAiSseStream, type StreamMeterResult } from './translate.ts';

const encoder = new TextEncoder();

describe('meterOpenAiSseStream', () => {
	test('settles onComplete once when the upstream read rejects mid-stream', async () => {
		let pulls = 0;
		const upstream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls += 1;
				if (pulls === 1) {
					controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
					return;
				}
				throw new Error('upstream model server reset');
			},
		});

		const completions: StreamMeterResult[] = [];
		const metered = meterOpenAiSseStream(upstream, {
			clientAskedUsage: false,
			startedAtMs: performance.now(),
			onComplete: (result) => completions.push(result),
		});

		const reader = metered.getReader();
		let streamError: unknown;
		try {
			while (true) {
				const { done } = await reader.read();
				if (done) break;
			}
		} catch (err) {
			streamError = err;
		}

		expect(streamError).toBeInstanceOf(Error);
		expect((streamError as Error).message).toBe('upstream model server reset');
		// The caller's concurrency reservation is released through onComplete, so it must run exactly once.
		expect(completions).toHaveLength(1);
	});

	test('calls onComplete on a clean upstream end', async () => {
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('data: [DONE]\n\n'));
				controller.close();
			},
		});

		const completions: StreamMeterResult[] = [];
		const metered = meterOpenAiSseStream(upstream, {
			clientAskedUsage: false,
			startedAtMs: performance.now(),
			onComplete: (result) => completions.push(result),
		});

		const text = await new Response(metered).text();
		expect(text).toBe('data: [DONE]\n\n');
		expect(completions).toHaveLength(1);
	});
});
