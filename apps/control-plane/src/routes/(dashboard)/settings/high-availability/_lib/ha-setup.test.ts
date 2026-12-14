import { describe, expect, test } from 'bun:test';
import { addressScope } from './ha-setup.ts';

describe('addressScope', () => {
	test('public IPv4 and IPv6 addresses a cloud balancer can reach', () => {
		for (const address of ['212.83.152.90', '51.159.36.57', '8.8.8.8', '2001:db8::1', '2a01:4f8::2'])
			expect(addressScope(address)).toBe('public');
	});

	test('private, shared, loopback and link-local ranges', () => {
		for (const address of [
			'10.10.10.12',
			'172.16.0.1',
			'172.31.255.255',
			'192.168.1.20',
			'100.64.0.1',
			'127.0.0.1',
			'169.254.1.1',
			'::1',
			'fd00::1',
			'fc12:3456::1',
			'fe80::1'
		])
			expect(addressScope(address)).toBe('private');
	});

	test('the edges of 172.16/12 and 100.64/10 are public', () => {
		expect(addressScope('172.15.0.1')).toBe('public');
		expect(addressScope('172.32.0.1')).toBe('public');
		expect(addressScope('100.63.0.1')).toBe('public');
		expect(addressScope('100.128.0.1')).toBe('public');
	});

	test('no address, or something that is not an IP', () => {
		expect(addressScope(null)).toBe('none');
		expect(addressScope('')).toBe('none');
		expect(addressScope('edge.example.com')).toBe('none');
	});
});
