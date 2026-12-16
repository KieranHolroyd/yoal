import { describe, expect, test } from 'bun:test';
import { CoreError, NotFoundError } from '@yoal/core';
import { isDeniedError } from './denied.js';

describe('isDeniedError', () => {
	test('a refused permission (core forbidden) is a denial', () => {
		expect(isDeniedError(new CoreError('forbidden', 'Platform admin permission required.', 403))).toBe(true);
	});

	test('contracts-style ForbiddenError is a denial by name', () => {
		const refused = Object.assign(new Error('Missing permission platform:read'), { name: 'ForbiddenError' });
		expect(isDeniedError(refused)).toBe(true);
	});

	test('other failures are not denials, so they surface', () => {
		expect(isDeniedError(new Error('SQLITE_ERROR: no such table: node_resource_history'))).toBe(false);
		expect(isDeniedError(new CoreError('validation', 'The range must end after it starts.', 422))).toBe(false);
		expect(isDeniedError(new NotFoundError('Node'))).toBe(false);
		expect(isDeniedError(null)).toBe(false);
		expect(isDeniedError('forbidden')).toBe(false);
	});
});
