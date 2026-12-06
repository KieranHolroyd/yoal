import { describe, expect, test } from 'bun:test';
import { verifyDelivery, webhookSource, type HeaderReader } from './events.ts';

const headers = (values: Record<string, string>): HeaderReader => ({ get: (name) => values[name.toLowerCase()] ?? null });

describe('webhook verification', () => {
	const body = '{"a":1}';
	test('GitLab compares the token in constant time', () => {
		expect(webhookSource(headers({ 'x-gitlab-event': 'Push Hook', 'x-gitlab-token': 's3cret' }))).toBe('gitlab');
		expect(verifyDelivery('gitlab', 's3cret', body, headers({ 'x-gitlab-token': 's3cret' }))).toBe(true);
		expect(verifyDelivery('gitlab', 's3cret', body, headers({ 'x-gitlab-token': 'wrong!' }))).toBe(false);
		expect(verifyDelivery('gitlab', 's3cret', body, headers({}))).toBe(false);
	});
});
