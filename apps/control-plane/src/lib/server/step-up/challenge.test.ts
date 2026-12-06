import { describe, expect, test } from 'bun:test';
import { emailChallengeUsable, emailCodeMatches, hashEmailCode, verifyTotpStep } from './challenge';
import { STEP_UP_EMAIL_MAX_ATTEMPTS, STEP_UP_EMAIL_TTL_MS } from './policy';

describe('TOTP', () => {
	// RFC 6238 test vector (SHA-1, ASCII secret). The RFC prints eight digits; six are the last six.
	const secret = '12345678901234567890';

	test('accepts the current step', () => {
		expect(verifyTotpStep(secret, '287082', 59_000, { window: 0 })).toBe(1);
	});

	test('rejects a wrong code', () => {
		expect(verifyTotpStep(secret, '287083', 59_000, { window: 0 })).toBeNull();
	});
});

describe('email codes', () => {
	test('stores only a hash and compares in constant time', () => {
		const hash = hashEmailCode('123456');
		expect(hash).not.toContain('123456');
		expect(emailCodeMatches(hash, '123456')).toBe(true);
		expect(emailCodeMatches(hash, '123457')).toBe(false);
	});

	test('a challenge expires and has a five-attempt budget', () => {
		const now = 1_700_000_000_000;
		const challenge = { hash: hashEmailCode('123456'), attempts: 0, expiresAt: now + STEP_UP_EMAIL_TTL_MS };
		expect(emailChallengeUsable(challenge, now)).toBe(true);
		expect(emailChallengeUsable({ ...challenge, expiresAt: now - 1 }, now)).toBe(false);
		expect(emailChallengeUsable({ ...challenge, attempts: STEP_UP_EMAIL_MAX_ATTEMPTS }, now)).toBe(false);
	});
});
