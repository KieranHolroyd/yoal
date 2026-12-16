import { describe, expect, test } from 'bun:test';
import { safeReturnTo, scriptJson } from '../src/http.ts';

describe('safeReturnTo', () => {
	test('keeps ordinary same-site paths', () => {
		expect(safeReturnTo('/account?tab=security', '/fallback')).toBe('/account?tab=security');
	});

	test('a path that looks like a script close is neutralised when embedded in a script', () => {
		const payload = '/</script><script>alert(1)</script>';
		const embedded = scriptJson(safeReturnTo(payload, '/account', 'https://auth.example'));
		expect(embedded).not.toContain('</script');
	});

	test('rejects control characters and line breaks in a path', () => {
		expect(safeReturnTo('/a\nb', '/account')).toBe('/account');
		expect(safeReturnTo('/a\u0000b', '/account')).toBe('/account');
		expect(safeReturnTo('/a\u007fb', '/account')).toBe('/account');
	});
});

describe('scriptJson', () => {
	test('serializes a value that cannot close a script element', () => {
		const out = scriptJson('/</script><script>alert(1)</script>');
		expect(out).not.toContain('<');
		expect(out).not.toContain('>');
		expect(out).toContain('\\u003c/script\\u003e');
		expect(JSON.parse(out)).toBe('/</script><script>alert(1)</script>');
	});

	test('escapes ampersands and line/paragraph separators', () => {
		const out = scriptJson('a&b\u2028c\u2029d');
		expect(out).not.toContain('&');
		expect(out).not.toContain('\u2028');
		expect(out).not.toContain('\u2029');
		expect(JSON.parse(out)).toBe('a&b\u2028c\u2029d');
	});
});
