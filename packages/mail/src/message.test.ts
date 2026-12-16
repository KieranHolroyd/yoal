import { describe, expect, test } from 'bun:test';
import { headerFromAddress } from './message.ts';

describe('headerFromAddress', () => {
	test('accepts a single mailbox with or without a display name', () => {
		expect(headerFromAddress('"Doe, John" <john@verified.com>')).toBe('john@verified.com');
		expect(headerFromAddress('Ann <ann@verified.com>')).toBe('ann@verified.com');
		expect(headerFromAddress('ann@verified.com')).toBe('ann@verified.com');
	});

	test('rejects a From list with several angle-addr mailboxes (bug #87)', () => {
		expect(headerFromAddress('A <ok@verified.com>, B <victim@other.com>')).toBeNull();
	});

	test('rejects a From list of bare addresses', () => {
		expect(headerFromAddress('ok@verified.com, victim@other.com')).toBeNull();
	});

	test('rejects a second angle-addr without a comma', () => {
		expect(headerFromAddress('A <ok@verified.com> B <victim@other.com>')).toBeNull();
	});
});
