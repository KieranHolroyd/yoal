import { describe, expect, test } from 'bun:test';
import { studioFingerprint } from '@yoal/core';
import { historyFingerprint, openHistory, prepend, type HistoryEntry } from './history.js';

const entry = (input: string, fingerprint?: string): HistoryEntry => ({
	input,
	ranAt: '2026-12-15T10:00:00.000Z',
	ms: 3,
	rows: 1,
	ok: true,
	...(fingerprint ? { fingerprint } : {})
});

describe('studio query history (D411)', () => {
	test('the browser fingerprint equals the audit fingerprint', async () => {
		for (const input of ["SELECT * FROM t WHERE id = 42 -- hi", "select  *\nfrom t where id = 'x'", '{"find":"c"}'])
			expect(await historyFingerprint(input)).toBe(studioFingerprint(input));
	});

	test('a rerun with other literals replaces its entry and counts runs', async () => {
		const a = await historyFingerprint('select * from t where id = 1');
		const b = await historyFingerprint('SELECT * FROM t WHERE id = 2');
		expect(a).toBe(b);
		let list = prepend([], entry('select * from t where id = 1', a));
		list = prepend(list, entry('select 1', await historyFingerprint('select 1')));
		list = prepend(list, entry('SELECT * FROM t WHERE id = 2', b));
		expect(list.map((item) => [item.input, item.runs])).toEqual([
			['SELECT * FROM t WHERE id = 2', 2],
			['select 1', 1]
		]);
	});

	test('legacy entries without a fingerprint are kept as they are', async () => {
		const history = openHistory('db-legacy', null);
		await history.add(entry('select 1'));
		await history.add(entry('select 1'));
		expect((await history.list()).length).toBe(2);
	});
});
