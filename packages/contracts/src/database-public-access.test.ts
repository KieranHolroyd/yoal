import { describe, expect, test } from 'bun:test';
import {
	checkPublicCidr,
} from './database-public-access.ts';

describe('public access CIDRs', () => {
	test('refuses host bits, broad prefixes and every non-internet range', () => {
		expect(checkPublicCidr('203.0.113.7/24')).toMatchObject({ ok: false, reason: expect.stringContaining('203.0.113.0/24') });
		expect(checkPublicCidr('0.0.0.0/0')).toMatchObject({ ok: false, reason: expect.stringContaining('broader than /8') });
		expect(checkPublicCidr('4.0.0.0/7')).toMatchObject({ ok: false });
		expect(checkPublicCidr('2a00::/16')).toMatchObject({ ok: false, reason: expect.stringContaining('/32') });
		for (const blocked of ['10.1.2.0/24', '10.47.0.1', '172.16.5.5', '192.168.1.0/24', '100.64.0.1', '127.0.0.1', '169.254.1.1', '224.0.0.1', '::1', 'fd00::/8', 'fe80::1', '::ffff:10.0.0.1'])
			expect(checkPublicCidr(blocked).ok).toBe(false);
		// A public range that contains a private one is refused too.
		expect(checkPublicCidr('8.0.0.0/8').ok).toBe(true);
		expect(checkPublicCidr('192.0.0.0/8').ok).toBe(false);
		expect(checkPublicCidr('nonsense').ok).toBe(false);
		expect(checkPublicCidr('1.2.3.4/33').ok).toBe(false);
		expect(checkPublicCidr('::ffff:1.2.3.0/120').ok).toBe(false);
	});
});
