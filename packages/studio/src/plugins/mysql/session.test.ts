import { describe, expect, test } from 'bun:test';
import { abortsTransaction } from './session';

describe('abortsTransaction', () => {
	test('deadlock and lock wait timeout end the apply transaction', () => {
		expect(abortsTransaction({ errno: 1213, message: 'Deadlock' } as never)).toBe(true);
		expect(abortsTransaction({ errno: 1205, message: 'Lock wait timeout' } as never)).toBe(true);
	});

	test('row-level refusals stay per-change conflicts', () => {
		expect(abortsTransaction({ errno: 1062, message: 'Duplicate entry' } as never)).toBe(false);
		expect(abortsTransaction({ errno: 3819, message: 'Check constraint' } as never)).toBe(false);
	});
});
