import { describe, expect, test } from 'bun:test';
import { DEFAULT_LIMITS, providerFor } from './shaping.ts';

describe('providerFor', () => {
	test('maps the big providers by recipient domain', () => {
		expect(providerFor('gmail.com').key).toBe('google');
		expect(providerFor('outlook.com').key).toBe('microsoft');
		expect(providerFor('outlook.co.uk').key).toBe('microsoft');
		expect(providerFor('yahoo.co.jp').key).toBe('yahoo');
		expect(providerFor('icloud.com').key).toBe('apple');
	});

	test('does not treat look-alike domains as a big provider', () => {
		expect(providerFor('live.example.com')).toEqual({ key: 'domain:live.example.com', limits: DEFAULT_LIMITS });
		expect(providerFor('yahoo.evil.example').key).toBe('domain:yahoo.evil.example');
		expect(providerFor('gmail.com.attacker.example').key).toBe('domain:gmail.com.attacker.example');
	});

	test('maps a custom domain by its MX host', () => {
		expect(providerFor('acme.example', 'aspmx.l.google.com').key).toBe('google');
		expect(providerFor('acme.example', 'acme-com.mail.protection.outlook.com').key).toBe('microsoft');
		expect(providerFor('acme.example', 'mx.acme.example').key).toBe('domain:acme.example');
		expect(providerFor('acme.example').key).toBe('domain:acme.example');
	});
});
