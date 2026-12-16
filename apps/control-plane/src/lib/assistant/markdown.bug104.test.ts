import { describe, expect, test } from 'bun:test';
import { safeHref } from './markdown';

describe('safeHref', () => {
	test('accepts relative dashboard paths as internal', () => {
		expect(safeHref('/apps/web')).toEqual({ href: '/apps/web', internal: true });
	});

	test('rejects protocol-relative and backslash-prefixed paths', () => {
		expect(safeHref('//evil.example')).toBeNull();
		expect(safeHref('/\\evil.example')).toBeNull();
		expect(safeHref('/\\\\evil.example')).toBeNull();
	});

	test('rejects tab, newline and carriage return after the leading slash', () => {
		expect(safeHref('/\t/evil.example')).toBeNull();
		expect(safeHref('/\n/evil.example')).toBeNull();
		expect(safeHref('/\r/evil.example')).toBeNull();
	});

	test('still accepts http(s) URLs as external', () => {
		expect(safeHref('https://example.com/a')).toEqual({
			href: 'https://example.com/a',
			internal: false
		});
	});

	test('rejects other schemes', () => {
		expect(safeHref('javascript:alert(1)')).toBeNull();
	});
});
