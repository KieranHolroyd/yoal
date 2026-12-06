import { describe, expect, test } from 'bun:test';
import {
	authPathAllowedBeforeSecondFactor,
	continueTo,
	factorProvedBy,
	isExemptBeforeSecondFactor,
	secondFactorState,
} from './second-factor-policy';

const owner = { enforce: true, role: 'owner' as const, kind: 'user' as const, sessionFactor: null, hasFactor: true };

describe('secondFactorState', () => {
	test('owners without a proven factor are challenged, or sent to enrol', () => {
		expect(secondFactorState(owner)).toBe('challenge');
		expect(secondFactorState({ ...owner, hasFactor: false })).toBe('enrol');
	});
});

describe('isExemptBeforeSecondFactor', () => {
	test('dashboard, REST, consent and CLI approval are gated', () => {
		for (const path of ['/overview', '/settings', '/settings/account', '/api/v1/projects', '/consent', '/cli/login', '/two-factorx', '/setupx', '/_yoal/site-login'])
			expect(isExemptBeforeSecondFactor(path)).toBe(false);
	});
});

describe('authPathAllowedBeforeSecondFactor', () => {
	test('enrolment is allowed only while the owner has no factor', () => {
		for (const path of ['/passkey/generate-register-options', '/passkey/verify-registration', '/two-factor/enable']) {
			expect(authPathAllowedBeforeSecondFactor(path, false)).toBe(true);
			expect(authPathAllowedBeforeSecondFactor(path, true)).toBe(false);
		}
	});

	test('everything that grants access or changes factors waits', () => {
		for (const path of ['/api-key/create', '/organization/invite-member', '/oauth2/authorize', '/oauth2/continue', '/oauth2/consent', '/passkey/delete-passkey', '/two-factor/disable', '/two-factor/generate-backup-codes'])
			expect(authPathAllowedBeforeSecondFactor(path, false)).toBe(false);
	});
});

describe('password reset endpoints', () => {
	test('a reset proves no factor, so it never satisfies the owner check', () => {
		for (const path of ['/request-password-reset', '/reset-password', '/reset-password/abc123'])
			expect(factorProvedBy(path)).toBeUndefined();
	});
});

describe('continueTo', () => {
	const origin = 'https://control.example.com';
	test('refuses off-origin, empty and loop-back targets', () => {
		for (const raw of [null, '', '//evil.com', '/\\evil.com', 'https://evil.com/', '/two-factor', '/login', '/api/auth/x', '/'])
			expect(continueTo(raw, origin)).toBe('/overview');
	});
});
