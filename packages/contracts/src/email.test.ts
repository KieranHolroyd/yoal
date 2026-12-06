import { describe, expect, test } from 'bun:test';
import { emailSendSchema } from './email.ts';

describe('emailSendSchema', () => {
	const base = { from: 'hi@example.com', to: ['a@b.org'], subject: 'Hello', text: 'x' };
	test('refuses header injection and reserved headers', () => {
		expect(emailSendSchema.safeParse({ ...base, subject: 'a\r\nBcc: x@y.z' }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Ok': 'a\nb' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { From: 'x@y.z' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Yoal-Org': 'x' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Campaign': 'spring' } }).success).toBe(true);
	});
});
