import { describe, expect, test } from 'bun:test';
import {
	evaluateAccessEdge,
	evaluateAccessPolicy,
	serviceTokenRules,
	sha256Hex,
	type AccessPolicyRule,
} from './access-policy.ts';

const rule = (
	idx: number,
	action: 'allow' | 'deny',
	matcher: AccessPolicyRule['matcher'],
): AccessPolicyRule => ({ idx, action, matcher });

const policy = (rules: AccessPolicyRule[], enabled = true) => ({ enabled, rules });

describe('evaluateAccessPolicy', () => {
	test('deny wins over an earlier allow', () => {
		const decision = evaluateAccessPolicy(
			policy([
				rule(0, 'allow', { type: 'anyMember' }),
				rule(1, 'deny', { type: 'email', email: 'contractor@example.com' }),
			]),
			{ member: true, userId: 'user_1', email: 'contractor@example.com' },
		);
		expect(decision).toBe('deny');
	});

	test('matches a service token by header hash, never the raw value', () => {
		const token = 'yoal-service-token';
		const rules = [
			rule(0, 'deny', { type: 'serviceToken', header: 'x-yoal-token', tokenHash: sha256Hex('wrong') }),
			rule(1, 'allow', { type: 'serviceToken', header: 'x-yoal-token', tokenHash: sha256Hex(token) }),
		];
		expect(
			evaluateAccessPolicy(policy(rules), {}, { headers: { 'x-yoal-token': token } }),
		).toBe('allow');
		expect(
			evaluateAccessPolicy(policy(rules), {}, { headers: { 'x-yoal-token': 'not-it' } }),
		).toBe('deny');
	});

	test('defaults to deny for a signed-in visitor with no matching rule', () => {
		expect(
			evaluateAccessPolicy(policy([rule(0, 'allow', { type: 'emailDomain', domain: 'example.com' })]), {
				member: true,
				userId: 'user_1',
				email: 'person@other.test',
			}),
		).toBe('deny');
	});

	test('a disabled policy denies everything', () => {
		expect(
			evaluateAccessPolicy(
				policy([rule(0, 'allow', { type: 'anyMember' })], false),
				{ member: true, userId: 'user_1' },
			),
		).toBe('deny');
	});
});

describe('evaluateAccessEdge', () => {
	const token = 'yoal-service-token';
	const tokens = serviceTokenRules(
		policy([
			rule(0, 'allow', { type: 'serviceToken', header: 'X-Yoal-Access-Token', tokenHash: sha256Hex(token) }),
			rule(1, 'deny', { type: 'serviceToken', header: 'X-Blocked', tokenHash: sha256Hex('blocked') }),
		]),
	);

	test('a machine-only policy denies rather than sending a machine to a login page', () => {
		expect(evaluateAccessEdge(tokens, {}, false)).toEqual({ decision: 'deny' });
	});

	test('a matching deny token beats an allow, whatever the header order', () => {
		const rules = serviceTokenRules(
			policy([
				rule(0, 'allow', { type: 'serviceToken', header: 'X-Yoal-Access-Token', tokenHash: sha256Hex(token) }),
				rule(1, 'deny', { type: 'serviceToken', header: 'X-Yoal-Access-Token', tokenHash: sha256Hex('blocked') }),
			]),
		);
		expect(evaluateAccessEdge(rules, { 'x-yoal-access-token': 'blocked' }, true)).toEqual({
			decision: 'deny',
			header: 'x-yoal-access-token',
		});
	});
});
