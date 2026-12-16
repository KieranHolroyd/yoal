import { describe, expect, test } from 'bun:test';
import { InvalidCursorError, clampPageLimit, decodeCursor, encodeCursor, paginate, pageQuerySchema } from './pagination.ts';

describe('cursor pagination (D341)', () => {
	test('cursors round-trip and are opaque base64url', () => {
		const cursor = encodeCursor('deployments', [1_765_000_000_000, 'dep_ä']);
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(decodeCursor('deployments', cursor, 2)).toEqual([1_765_000_000_000, 'dep_ä']);
		expect(pageQuerySchema.parse({ cursor, limit: '20' })).toEqual({ cursor, limit: 20 });
	});

	test('a cursor from another list, of another arity or garbage is refused', () => {
		const cursor = encodeCursor('builds', [1, 'b']);
		expect(() => decodeCursor('deployments', cursor, 2)).toThrow(InvalidCursorError);
		expect(() => decodeCursor('builds', cursor, 3)).toThrow(InvalidCursorError);
		expect(() => decodeCursor('builds', 'not a cursor!', 2)).toThrow(InvalidCursorError);
		expect(() => decodeCursor('builds', 'AAAA', 2)).toThrow(InvalidCursorError);
		expect(() => decodeCursor('builds', encodeCursor('builds', [1, { x: 1 } as unknown as string]), 2)).toThrow(InvalidCursorError);
	});

	test('paginate keeps limit rows and points past the last one', () => {
		const rows = [5, 4, 3];
		const page = paginate(rows, 2, 'n', (row) => [row]);
		expect(page.items).toEqual([5, 4]);
		expect(decodeCursor('n', page.nextCursor!, 1)).toEqual([4]);
		expect(paginate([5, 4], 2, 'n', (row) => [row]).nextCursor).toBeNull();
	});

	test('clampPageLimit', () => {
		expect(clampPageLimit(null)).toBe(50);
		expect(clampPageLimit('')).toBe(50);
		expect(clampPageLimit('abc', 20)).toBe(20);
		expect(clampPageLimit('0')).toBe(50);
		expect(clampPageLimit('999', 50, 200)).toBe(200);
		expect(clampPageLimit('7.9')).toBe(7);
	});
});
