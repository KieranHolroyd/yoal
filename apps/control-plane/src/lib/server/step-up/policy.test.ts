import { describe, expect, test } from 'bun:test';
import { chooseMethods, isTotpReplay, isVerificationFresh, methodAllowed } from './policy';

const none = { passkey: false, totp: false, password: false, email: false };

describe('chooseMethods', () => {
	test('a passkey-only account gets no weaker alternative', () => {
		const choice = chooseMethods({ ...none, passkey: true, password: true, email: true });
		expect(choice.preferred).toBe('passkey');
		expect(choice.alternatives).toEqual([]);
		expect(choice.methods).not.toContain('password');
		expect(choice.methods).not.toContain('email');
	});

	test('any strong factor removes password and email from the list', () => {
		const choice = chooseMethods({ ...none, totp: true, password: true, email: true });
		expect(choice.methods).toEqual(['totp', 'backup-code']);
		expect(methodAllowed(choice, 'password')).toBe(false);
		expect(methodAllowed(choice, 'email')).toBe(false);
	});
});

describe('freshness', () => {
	const now = 1_700_000_000_000;
	const window = 30 * 60 * 1000;

	test('the window is fixed: exactly 30 minutes old is not fresh', () => {
		expect(
			isVerificationFresh({ at: now - window, class: 'strong', strongest: 'strong' }, now, window),
		).toBe(false);
	});

	test('a basic verification does not satisfy a strong account', () => {
		expect(
			isVerificationFresh({ at: now - 60_000, class: 'basic', strongest: 'strong' }, now, window),
		).toBe(false);
	});
});

describe('replay and masking', () => {
	test('a TOTP step can be accepted once, and a later step is still accepted', () => {
		expect(isTotpReplay(null, 100)).toBe(false);
		expect(isTotpReplay(100, 100)).toBe(true);
		expect(isTotpReplay(100, 99)).toBe(true);
		expect(isTotpReplay(100, 101)).toBe(false);
	});
});
