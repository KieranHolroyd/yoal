import { describe, expect, test } from 'bun:test';
import { isAuthenticatedApi } from './api-auth.ts';

describe('isAuthenticatedApi', () => {
	test('service-token touch answers without a platform session', () => {
		expect(isAuthenticatedApi('/api/v1/access/service-tokens/touch')).toBe(false);
	});

	test('other access endpoints still require a principal', () => {
		expect(isAuthenticatedApi('/api/v1/access-policies')).toBe(true);
		expect(isAuthenticatedApi('/api/v1/access/service-tokens/touch/extra')).toBe(true);
	});
});
