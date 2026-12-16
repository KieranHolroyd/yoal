import { describe, expect, test } from 'bun:test';
import { meterOpenAiSseStream, sseDataPayload, type StreamMeterResult } from './translate.ts';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
}

async function meter(
	chunks: string[],
	clientAskedUsage = false,
): Promise<{ out: string; result: StreamMeterResult }> {
	let result: StreamMeterResult | undefined;
	const body = meterOpenAiSseStream(streamOf(chunks), {
		clientAskedUsage,
		startedAtMs: performance.now(),
		onComplete: (r) => {
			result = r;
		},
	});
	const out = await new Response(body).text();
	if (!result) throw new Error('onComplete was not called');
	return { out, result };
}

const CONTENT = '{"choices":[{"delta":{"content":"hi"}}]}';
const USAGE = '{"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}';

describe('sseDataPayload', () => {
	test('reads data with and without a space and joins multi-line data', () => {
		expect(sseDataPayload('data: {"a":1}')).toBe('{"a":1}');
		expect(sseDataPayload('data:{"a":1}')).toBe('{"a":1}');
		expect(sseDataPayload('event: message\nid: 4\ndata: {"a":1}')).toBe('{"a":1}');
		expect(sseDataPayload('data: one\ndata: two')).toBe('one\ntwo');
	});

	test('returns null for blocks without a data field', () => {
		expect(sseDataPayload('event: ping')).toBeNull();
		expect(sseDataPayload(': keep-alive comment')).toBeNull();
	});
});

describe('meterOpenAiSseStream usage metering', () => {
	test('LF framing counts usage and strips the synthetic usage chunk', async () => {
		const { out, result } = await meter([
			`data: ${CONTENT}\n\n`,
			`data: ${USAGE}\n\n`,
			'data: [DONE]\n\n',
		]);
		expect(result.inputTokens).toBe(7);
		expect(result.outputTokens).toBe(3);
		expect(out).toContain('"content":"hi"');
		expect(out).not.toContain('"usage"');
		expect(out).toContain('data: [DONE]');
	});

	test('CRLF framing (\\r\\n\\r\\n) counts usage and strips the usage chunk', async () => {
		const { out, result } = await meter([
			`data: ${CONTENT}\r\n\r\n`,
			`data: ${USAGE}\r\n\r\n`,
			'data: [DONE]\r\n\r\n',
		]);
		expect(result.inputTokens).toBe(7);
		expect(result.outputTokens).toBe(3);
		expect(out).not.toContain('"usage"');
		expect(out).not.toContain('\r');
	});

	test('a CR split from its LF across chunks is still paired', async () => {
		const { result, out } = await meter([
			`data: ${CONTENT}\r`,
			`\n\r\ndata: ${USAGE}\r`,
			'\n\r\n',
		]);
		expect(result.inputTokens).toBe(7);
		expect(result.outputTokens).toBe(3);
		expect(out).not.toContain('"usage"');
	});

	test('data: without a space is parsed', async () => {
		const { result, out } = await meter([`data:${CONTENT}\n\n`, `data:${USAGE}\n\n`]);
		expect(result.inputTokens).toBe(7);
		expect(result.outputTokens).toBe(3);
		expect(out).not.toContain('"usage"');
	});

	test('a usage block led by an event: line is parsed and stripped', async () => {
		const { result, out } = await meter([
			`event: message\ndata: ${CONTENT}\n\n`,
			`event: message\nid: 9\ndata: ${USAGE}\n\n`,
		]);
		expect(result.inputTokens).toBe(7);
		expect(result.outputTokens).toBe(3);
		expect(out).toContain('"content":"hi"');
		expect(out).not.toContain('"usage"');
	});

	test('usage is kept in the stream when the client asked for it', async () => {
		const { result, out } = await meter([`data: ${USAGE}\r\n\r\n`], true);
		expect(result.inputTokens).toBe(7);
		expect(out).toContain('"usage"');
	});
});
