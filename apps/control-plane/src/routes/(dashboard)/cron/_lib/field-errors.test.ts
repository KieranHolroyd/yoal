import { describe, expect, test } from 'bun:test';
import { cronFieldFor, cronFormErrors } from './field-errors.js';

describe('cron form field errors', () => {
	test('issue paths map to the fields the form shows', () => {
		expect(cronFieldFor(['name'])).toBe('name');
		expect(cronFieldFor(['target', 'url'])).toBe('target.url');
		expect(cronFieldFor(['target', 'headers', 'X-Token'])).toBe('target.headers');
		expect(cronFieldFor(['target'])).toBeNull();
		expect(cronFieldFor(['nonsense'])).toBeNull();
		expect(cronFieldFor([])).toBeNull();
		expect(cronFieldFor('name')).toBeNull();
	});

	test('placed issues point the alert at the fields', () => {
		const result = cronFormErrors('Invalid request.', [
			{ path: ['name'], message: 'Use lowercase letters' },
			{ path: ['target', 'url'], message: 'Enter a full URL' },
			{ path: ['target', 'url'], message: 'second issue on the same field is dropped' }
		]);
		expect(result.fields).toEqual({
			name: 'Use lowercase letters',
			'target.url': 'Enter a full URL'
		});
		expect(result.message).toBe('Check the highlighted fields.');
	});

	test('issues the form cannot place stay in the alert, with their path', () => {
		const result = cronFormErrors('Invalid request.', [
			{ path: ['timeoutSeconds'], message: 'Too long' },
			{ path: ['target'], message: 'Invalid input' }
		]);
		expect(result.fields).toEqual({ timeoutSeconds: 'Too long' });
		expect(result.message).toBe('target: Invalid input');
	});

	test('a plain server message stays in the alert', () => {
		expect(cronFormErrors('nightly is already taken.')).toEqual({
			fields: {},
			message: 'nightly is already taken.'
		});
		expect(cronFormErrors('').message).toBeNull();
	});
});
