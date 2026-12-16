import { describe, expect, test } from 'bun:test';
import { apiErrorBody, apiErrorSchema, normalizeApiError, summariseIssues } from './api-error.ts';

describe('api error envelope (D340)', () => {
	test('a bare code gets a message and the request id', () => {
		const body = normalizeApiError({ error: 'method_not_allowed' }, 405, 'req_1');
		expect(body).toEqual({ error: 'method_not_allowed', message: 'This method is not allowed on this path.', requestId: 'req_1' });
		expect(apiErrorSchema.safeParse(body).success).toBe(true);
	});

	test('validation issues become the message and stay as issues', () => {
		const issues = [{ path: ['name'], message: 'Too short' }, { path: ['files', 0, 'path'], message: 'Required' }];
		const body = normalizeApiError({ error: 'validation', issues }, 422, 'req_2');
		expect(body.message).toBe('Invalid request: name: Too short; files.0.path: Required');
		expect(body.issues).toEqual(issues);
	});

	test('server_error folds into internal and errorId is kept', () => {
		const body = normalizeApiError({ error: 'server_error', message: 'Could not create an API key.', errorId: 'sei_9' }, 500, 'req_3');
		expect(body).toMatchObject({ error: 'internal', message: 'Could not create an API key.', errorId: 'sei_9', requestId: 'req_3' });
	});

	test('a body without an error code takes one from the status', () => {
		expect(normalizeApiError({ message: 'Internal Error', errorId: 'x' }, 500).error).toBe('internal');
		expect(normalizeApiError({}, 404)).toMatchObject({ error: 'not_found', message: 'Not found.' });
		expect(normalizeApiError(undefined, 418)).toMatchObject({ error: 'bad_request' });
	});

	test('text, OAuth and nested shapes are understood', () => {
		expect(normalizeApiError('Forbidden: cross-site POST', 403)).toMatchObject({ error: 'forbidden', message: 'Forbidden: cross-site POST' });
		expect(normalizeApiError({ error: 'invalid_grant', error_description: 'Code expired.' }, 400)).toMatchObject({
			error: 'invalid_grant',
			message: 'Code expired.',
			error_description: 'Code expired.',
		});
		expect(normalizeApiError({ error: { code: 'conflict', message: 'Taken.', field: 'slug' } }, 409)).toMatchObject({
			error: 'conflict',
			message: 'Taken.',
			details: { field: 'slug' },
		});
	});

	test('route fields stay at the top level and an existing request id wins', () => {
		const body = normalizeApiError({ error: 'forbidden', message: 'No.', permission: 'project:read', requestId: 'mine' }, 403, 'req_4');
		expect(body).toMatchObject({ permission: 'project:read', requestId: 'mine' });
	});

	test('apiErrorBody fills an empty message', () => {
		expect(apiErrorBody('conflict', '', { suggestions: ['a'] })).toEqual({ suggestions: ['a'], error: 'conflict', message: 'The request conflicts with the current state.' });
		expect(apiErrorBody('server_error').error).toBe('internal');
	});

	test('summariseIssues caps the list', () => {
		const issues = Array.from({ length: 5 }, (_, index) => ({ path: [`f${index}`], message: 'bad' }));
		expect(summariseIssues(issues)).toBe('Invalid request: f0: bad; f1: bad; f2: bad (and 2 more)');
	});
});
