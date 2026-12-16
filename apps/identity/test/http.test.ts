import { describe, expect, test } from 'bun:test';
import { safeReturnTo } from '../src/http.ts';

describe('safeReturnTo', () => {
	test('accepts a plain same-site path', () => {
		expect(safeReturnTo('/pool/account', '/fallback')).toBe('/pool/account');
	});

	test('falls back for protocol-relative and backslash paths', () => {
		expect(safeReturnTo('//evil.example', '/fallback')).toBe('/fallback');
		expect(safeReturnTo('/\\evil.example', '/fallback')).toBe('/fallback');
	});

	test('rejects tab and newline that browsers strip while parsing URLs (bug #96)', () => {
		expect(safeReturnTo('/\t/evil.example', '/fallback')).toBe('/fallback');
		expect(safeReturnTo('/\n/evil.example', '/fallback')).toBe('/fallback');
		expect(safeReturnTo('/\r/evil.example', '/fallback')).toBe('/fallback');
		expect(safeReturnTo('/\u0000/evil.example', '/fallback')).toBe('/fallback');
	});
});
