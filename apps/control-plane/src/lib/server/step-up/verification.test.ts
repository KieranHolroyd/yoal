import { describe, expect, test } from 'bun:test';
import { verificationFromSession } from './verification';

describe('verificationFromSession', () => {
	test('fails closed without a time or a class', () => {
		expect(verificationFromSession(null)).toBeUndefined();
		expect(verificationFromSession({ verificationClass: 'strong' })).toBeUndefined();
		expect(verificationFromSession({ verificationAt: 1_700_000_000_000 })).toBeUndefined();
		expect(
			verificationFromSession({ verificationAt: 1_700_000_000_000, verificationClass: 'nonsense' }),
		).toBeUndefined();
	});
});
