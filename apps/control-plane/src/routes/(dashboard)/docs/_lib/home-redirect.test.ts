import { describe, expect, test } from 'bun:test';
import { docsHomeTarget, initialDocsQuery } from './home-redirect.ts';

describe('docsHomeTarget', () => {
	test('keeps the query string', () => {
		expect(docsHomeTarget('/docs/getting-started/introduction', '?q=install')).toBe(
			'/docs/getting-started/introduction?q=install',
		);
		expect(docsHomeTarget('/docs/x', 'q=a&b=c')).toBe('/docs/x?q=a&b=c');
	});

	test('no query string, no question mark', () => {
		expect(docsHomeTarget('/docs/x', '')).toBe('/docs/x');
		expect(docsHomeTarget('/docs/x', '?')).toBe('/docs/x');
	});
});

describe('initialDocsQuery', () => {
	test('reads and trims q', () => {
		expect(initialDocsQuery(new URLSearchParams('q=%20caddy%20'))).toBe('caddy');
		expect(initialDocsQuery(new URLSearchParams(''))).toBe('');
		expect(initialDocsQuery(new URLSearchParams(`q=${'a'.repeat(300)}`))).toHaveLength(200);
	});
});
