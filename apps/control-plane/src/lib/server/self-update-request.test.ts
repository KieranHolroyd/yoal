import { describe, expect, test } from 'bun:test';
import { isSelfUpdateRequest } from './self-update-request.ts';

const url = (path: string) => new URL(`https://control.example.com${path}`);

describe('isSelfUpdateRequest', () => {
	test('matches only the update form action', () => {
		expect(isSelfUpdateRequest('POST', url('/settings/updates?/update'))).toBe(true);
		expect(isSelfUpdateRequest('POST', url('/settings/updates/?/update'))).toBe(true);
	});

	test('other actions on the page are still gated', () => {
		expect(isSelfUpdateRequest('POST', url('/settings/updates?/check'))).toBe(false);
		expect(isSelfUpdateRequest('POST', url('/settings/updates?/startRollout'))).toBe(false);
		expect(isSelfUpdateRequest('POST', url('/settings/updates'))).toBe(false);
		expect(isSelfUpdateRequest('POST', url('/settings/updates?/check&/update'))).toBe(false);
	});

	test('other paths and methods never match', () => {
		expect(isSelfUpdateRequest('GET', url('/settings/updates?/update'))).toBe(false);
		expect(isSelfUpdateRequest('POST', url('/settings/domains?/update'))).toBe(false);
		expect(isSelfUpdateRequest('POST', url('/api/v1/settings/updates?/update'))).toBe(false);
	});
});
