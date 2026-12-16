import { describe, expect, test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import { CoreError, ValidationError } from '@yoal/core';
import * as z from 'zod';
import { apiError, errorResponse, methodNotAllowed, pageParams } from './api.ts';
import { finalizeApiResponse, requestIdFor, usesApiEnvelope } from './api-envelope.ts';
import { withErrorContext } from './server-errors.ts';

/** The REST error envelope and request ids (docs/API.md §Errors, D340). */
const fakeEvent = { request: new Request('https://control.test/api/v1/x'), url: new URL('https://control.test/api/v1/x'), route: { id: null }, locals: {} } as unknown as RequestEvent;
const inRequest = <T>(run: () => Promise<T>) => withErrorContext(fakeEvent, run, 'req_test0001');

describe('request ids', () => {
	test('a sane incoming x-request-id is kept, anything else is replaced', () => {
		expect(requestIdFor(new Request('https://x.test', { headers: { 'x-request-id': 'trace-1234abcd' } }))).toBe('trace-1234abcd');
		expect(requestIdFor(new Request('https://x.test', { headers: { 'x-request-id': 'bad id <script>' } }))).toMatch(/^req_[0-9a-f]{24}$/);
		expect(requestIdFor(new Request('https://x.test'))).toMatch(/^req_[0-9a-f]{24}$/);
	});

	test('only /api/v1 and the OpenAPI document use the envelope', () => {
		expect(usesApiEnvelope('/api/v1/projects')).toBe(true);
		expect(usesApiEnvelope('/api/openapi.json')).toBe(true);
		for (const path of ['/api/objects/b/k', '/api/registry/v2/', '/api/iam/token', '/api/auth/session', '/projects']) expect(usesApiEnvelope(path)).toBe(false);
	});
});

describe('finalizeApiResponse', () => {
	const finalize = (response: Response, pathname = '/api/v1/projects') => finalizeApiResponse(response, { pathname, requestId: 'req_abc12345' });

	test('stamps the header on success and leaves the body alone', async () => {
		const response = await finalize(Response.json({ projects: [] }));
		expect(response.headers.get('x-request-id')).toBe('req_abc12345');
		expect(await response.json()).toEqual({ projects: [] });
	});

	test('a bare JSON error gains message and requestId', async () => {
		const response = await finalize(Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: 'GET' } }));
		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('GET');
		expect(await response.json()).toEqual({ error: 'method_not_allowed', message: 'This method is not allowed on this path.', requestId: 'req_abc12345' });
	});

	test('a plain-text or empty error becomes JSON', async () => {
		const text = await finalize(new Response('Forbidden: cross-site POST', { status: 403 }));
		expect(text.headers.get('content-type')).toContain('application/json');
		expect(await text.json()).toMatchObject({ error: 'forbidden', message: 'Forbidden: cross-site POST' });
		expect(await (await finalize(new Response(null, { status: 404 }))).json()).toMatchObject({ error: 'not_found', message: 'Not found.' });
	});

	test('SvelteKit error bodies and server_error are normalized', async () => {
		expect(await (await finalize(Response.json({ message: 'Internal Error', errorId: 'sei_1' }, { status: 500 }))).json()).toEqual({
			message: 'Internal Error',
			errorId: 'sei_1',
			error: 'internal',
			requestId: 'req_abc12345',
		});
		expect((await (await finalize(Response.json({ error: 'server_error' }, { status: 500 }))).json()).error).toBe('internal');
	});

	test('errors outside /api/v1 and non-JSON types are untouched', async () => {
		const s3 = await finalize(new Response('<Error/>', { status: 404, headers: { 'content-type': 'application/xml' } }), '/api/objects/b/k');
		expect(await s3.text()).toBe('<Error/>');
		const oauth = await finalize(Response.json({ error: 'invalid_grant' }, { status: 400 }), '/api/iam/token');
		expect(await oauth.json()).toEqual({ error: 'invalid_grant' });
		const html = await finalize(new Response('<p>no</p>', { status: 404, headers: { 'content-type': 'text/html' } }));
		expect(await html.text()).toBe('<p>no</p>');
	});
});

describe('errorResponse', () => {
	test('zod errors are 422 validation with a message and issues', async () => {
		const parsed = z.object({ name: z.string().min(3) }).safeParse({ name: 'x' });
		const response = await inRequest(async () => errorResponse(parsed.error));
		expect(response.status).toBe(422);
		const body = await response.json();
		expect(body).toMatchObject({ error: 'validation', requestId: 'req_test0001', issues: [{ path: ['name'] }] });
		expect(body.message).toStartWith('Invalid request: name:');
	});

	test('core errors keep their code, message and suggestions', async () => {
		const conflict = Object.assign(new CoreError('conflict', '"blog" is already taken.', 409), { suggestions: ['blog-app'] });
		const body = await (await inRequest(async () => errorResponse(conflict))).json();
		expect(body).toEqual({ suggestions: ['blog-app'], error: 'conflict', message: '"blog" is already taken.', requestId: 'req_test0001' });
		expect((await errorResponse(new ValidationError('Bad.')).json()).message).toBe('Bad.');
	});

	test('unexpected errors are 500 internal', async () => {
		const original = console.error;
		console.error = () => {};
		try {
			const response = await inRequest(async () => errorResponse(new Error('boom')));
			expect(response.status).toBe(500);
			expect(await response.json()).toMatchObject({ error: 'internal', message: 'Internal server error', requestId: 'req_test0001' });
		} finally {
			console.error = original;
		}
	});

	test('contracts forbidden and step-up errors have messages', async () => {
		const forbidden = Object.assign(new Error('Missing permission project:read'), { name: 'ForbiddenError', permission: 'project:read' });
		expect(await errorResponse(forbidden).json()).toMatchObject({ error: 'forbidden', permission: 'project:read', message: 'Missing permission project:read' });
		const stepUp = Object.assign(new Error('x'), { name: 'StepUpRequiredError', permission: 'database:expose', level: 'always' });
		const body = await errorResponse(stepUp).json();
		expect(body).toMatchObject({ error: 'step_up_required', permission: 'database:expose', level: 'always' });
		expect(body.message).toBeTruthy();
	});

	test('helpers', async () => {
		const response = methodNotAllowed(['GET', 'POST']);
		expect(response.headers.get('allow')).toBe('GET, POST');
		expect(await response.json()).toEqual({ error: 'method_not_allowed', message: 'Use GET, POST on this path.' });
		expect(await apiError(404, 'not_found', null).json()).toEqual({ error: 'not_found', message: 'Not found.' });
		expect(pageParams(new URL('https://x.test/?limit=500&cursor=abc'))).toEqual({ limit: 200, cursor: 'abc' });
		expect(pageParams(new URL('https://x.test/'), { defaultLimit: 20 })).toEqual({ limit: 20, cursor: null });
	});
});
