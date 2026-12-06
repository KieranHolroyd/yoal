import { describe, expect, test } from 'bun:test';
import { bigintCell, cellToParam } from './cells.ts';
import { limitEvents } from './limits.ts';
import { decodeEvents, encodeEvent, type StudioEvent } from './protocol.ts';

async function collect(events: AsyncIterable<StudioEvent>) {
	const out: StudioEvent[] = [];
	for await (const e of events) out.push(e);
	return out;
}

describe('cells', () => {
	test('bigints outside the safe range become tagged strings and round-trip', () => {
		expect(bigintCell(42n)).toBe(42);
		const big = bigintCell(2n ** 63n - 1n);
		expect(big).toEqual({ $t: 'bigint', v: '9223372036854775807' });
		expect(cellToParam(big)).toBe(2n ** 63n - 1n);
	});
});

describe('limitEvents', () => {
	async function* source(): AsyncGenerator<StudioEvent> {
		yield { t: 'columns', columns: [{ name: 'n', nativeType: 'int', kind: 'number' }] };
		for (let i = 0; i < 10; i += 1) yield { t: 'rows', rows: Array.from({ length: 100 }, (_, j) => [i * 100 + j]) };
		yield { t: 'done', ms: 1, truncated: false };
	}
	test('truncates at maxRows, stops the source and ends with done', async () => {
		let cleaned = false;
		async function* tracked() {
			try {
				yield* source();
			} finally {
				cleaned = true;
			}
		}
		const events = await collect(limitEvents(tracked(), { maxRows: 250, maxBytes: 1e9 }));
		expect(events.flatMap((e) => (e.t === 'rows' ? e.rows : [])).length).toBe(250);
		expect(events.at(-1)).toMatchObject({ t: 'done', truncated: true });
		expect(cleaned).toBe(true);
	});
});

describe('protocol', () => {
	test('NDJSON encode/decode round-trips across arbitrary chunk boundaries', async () => {
		const events: StudioEvent[] = [
			{ t: 'columns', columns: [{ name: 'a', nativeType: 'text', kind: 'text' }] },
			{ t: 'rows', rows: [['x'], [{ $t: 'bigint', v: '9007199254740993' }]] },
			{ t: 'done', ms: 3, truncated: false },
		];
		const bytes = new TextEncoder().encode(events.map(encodeEvent).join(''));
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.subarray(i, i + 7));
				controller.close();
			},
		});
		expect(await collect(decodeEvents(body))).toEqual(events);
	});
});
