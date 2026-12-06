import { describe, expect, test } from 'bun:test';
import { Masker } from './masker.ts';

describe('Masker', () => {
	test('masks raw, base64 and URL-encoded forms', () => {
		const masker = new Masker();
		masker.add('p@ss w/rd');
		expect(masker.mask('token=p@ss w/rd end')).toBe('token=*** end');
		expect(masker.mask(`b64 ${Buffer.from('p@ss w/rd').toString('base64')}`)).toBe('b64 ***');
		expect(masker.mask(`url ${encodeURIComponent('p@ss w/rd')}`)).toBe('url ***');
	});

	test('masks base64 embedded without padding', () => {
		const masker = new Masker();
		masker.add('ab');
		const encoded = Buffer.from('ab').toString('base64'); // YWI=
		expect(masker.mask(`x${encoded.replace(/=+$/, '')}y`)).toBe('x***y');
	});

	test('longest value wins, so no fragment of a containing secret is left', () => {
		const masker = new Masker();
		masker.add('abc');
		masker.add('abcdef');
		expect(masker.mask('xx abcdef yy abc')).toBe('xx *** yy ***');
	});

	test('treats regex metacharacters literally and masks every occurrence', () => {
		const masker = new Masker();
		masker.add('a.b*c(d)[e]$');
		expect(masker.mask('a.b*c(d)[e]$ and aXb*c(d)[e]$ and a.b*c(d)[e]$')).toBe('*** and aXb*c(d)[e]$ and ***');
	});
});
