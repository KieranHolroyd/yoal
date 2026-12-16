import { describe, expect, test } from 'bun:test';
import { unescapeXml } from './storage-admin';

describe('unescapeXml', () => {
	test('decodes named and valid numeric references', () => {
		expect(unescapeXml('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#65; &#x41;')).toBe(`a & b <c> "d" 'e' A A`);
	});

	test('keeps out-of-range code points as their original text instead of throwing', () => {
		expect(unescapeXml('x &#x110000; y')).toBe('x &#x110000; y');
		expect(unescapeXml('x &#99999999999; y')).toBe('x &#99999999999; y');
	});
});
