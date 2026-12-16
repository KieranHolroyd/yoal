import { describe, expect, test } from 'bun:test';
import { assertSafeExternalUrl } from './translate.ts';

describe('assertSafeExternalUrl', () => {
	test.each([
		'http://[::ffff:169.254.169.254]/latest/meta-data',
		'http://[::ffff:127.0.0.1]/',
		'http://[::127.0.0.1]/',
		'http://[::7f00:1]/',
		'http://[::ffff:10.0.0.5]/',
		'http://[::1]/',
		'http://[::]/',
		'http://[fe80::1]/',
		'http://[febf::1]/',
		'http://[fe90::1]/',
		'http://[fc00::1]/',
		'http://[fd12:3456::1]/',
		'http://[64:ff9b::a9fe:a9fe]/',
		'http://127.0.0.1/',
	])('blocks %s', (url) => {
		expect(() => assertSafeExternalUrl(url)).toThrow();
	});

	test.each([
		'https://[2606:4700:4700::1111]/image.png',
		'https://[::ffff:8.8.8.8]/image.png',
		'https://example.com/image.png',
	])('allows %s', (url) => {
		expect(() => assertSafeExternalUrl(url)).not.toThrow();
	});
});
