import { describe, expect, mock, test } from 'bun:test';
import type { Principal } from '@yoal/contracts';

mock.module('../config', () => ({ authSecret: 'test-secret' }));

const { claimConfirmation, mintConfirmation, verifyConfirmation } = await import('./confirm.ts');

const principal = { userId: 'user-1', orgId: 'org-1' } as unknown as Principal;

describe('assistant confirmation tokens', () => {
	test('a token can be claimed once; a replay of the same token is refused', () => {
		const token = mintConfirmation(principal, 'cron_run_now', { id: 'job-1' });
		const verified = verifyConfirmation(token, principal);
		expect(verified.ok).toBe(true);
		if (!verified.ok) return;
		expect(claimConfirmation(verified)).toBe(true);
		expect(claimConfirmation(verified)).toBe(false);
	});

	test('two tokens minted for the same action are independent', () => {
		const a = verifyConfirmation(mintConfirmation(principal, 'cron_run_now', { id: 'job-1' }), principal);
		const b = verifyConfirmation(mintConfirmation(principal, 'cron_run_now', { id: 'job-1' }), principal);
		if (!a.ok || !b.ok) throw new Error('expected valid tokens');
		expect(claimConfirmation(a)).toBe(true);
		expect(claimConfirmation(b)).toBe(true);
	});
});
