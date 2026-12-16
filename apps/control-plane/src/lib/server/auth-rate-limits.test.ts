import { describe, expect, test } from 'bun:test';
import { AUTH_RATE_LIMIT_RULES, authRateLimitRuleFor, noteAuthRateLimit } from './auth-rate-limits';

describe('auth rate limits (D483)', () => {
	test('sign-in, magic-link verify and two-factor verify have explicit rules', () => {
		for (const path of ['/sign-in/email', '/magic-link/verify', '/two-factor/verify-totp', '/two-factor/verify-backup-code'])
			expect(AUTH_RATE_LIMIT_RULES[path as keyof typeof AUTH_RATE_LIMIT_RULES]).toBeDefined();
	});

	test('paths match exactly or by a trailing wildcard', () => {
		expect(authRateLimitRuleFor('/api/auth/sign-in/email')).toBe('/sign-in/email');
		expect(authRateLimitRuleFor('/api/auth/magic-link/verify')).toBe('/magic-link/verify');
		expect(authRateLimitRuleFor('/api/auth/reset-password/abc')).toBe('/reset-password/*');
		expect(authRateLimitRuleFor('/api/auth/sign-in/social')).toBeNull();
		expect(authRateLimitRuleFor('/settings')).toBeNull();
	});

	test('a tripped rule logs once per client per minute', () => {
		const lines: string[] = [];
		const log = (line: string) => lines.push(line);
		expect(noteAuthRateLimit('/api/auth/sign-in/email', 200, 'ip1', 0, log)).toBe(false);
		expect(noteAuthRateLimit('/api/auth/sign-in/email', 429, 'ip1', 1_000, log)).toBe(true);
		expect(noteAuthRateLimit('/api/auth/sign-in/email', 429, 'ip1', 30_000, log)).toBe(false);
		expect(noteAuthRateLimit('/api/auth/sign-in/email', 429, 'ip2', 30_000, log)).toBe(true);
		expect(noteAuthRateLimit('/api/auth/sign-in/email', 429, 'ip1', 61_001, log)).toBe(true);
		expect(lines[0]).toContain('/sign-in/email (5 per 60s)');
	});
});
