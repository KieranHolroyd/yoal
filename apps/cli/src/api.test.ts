import { describe, expect, test } from 'bun:test';
import { ApiClient } from './api.ts';
import { ApiError } from './errors.ts';

const token = 'sk_test_123';

async function withServer<T>(
	handler: (request: Request) => Response | Promise<Response>,
	run: (server: ReturnType<typeof Bun.serve>) => Promise<T>,
): Promise<T> {
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
	try {
		return await run(server);
	} finally {
		server.stop(true);
	}
}

function baseUrl(server: ReturnType<typeof Bun.serve>): string {
	return `http://127.0.0.1:${server.port}`;
}

describe('ApiClient', () => {
	test('sends bearer + origin headers and normalizes whoami', async () => {
		let seen: { url: string; authorization: string | null; origin: string | null } | undefined;
		await withServer(
			(request) => {
				seen = {
					url: request.url,
					authorization: request.headers.get('authorization'),
					origin: request.headers.get('origin'),
				};
				return Response.json({
					user: { id: 'usr_1', role: 'owner', orgId: 'org_1', kind: 'apiKey' },
					permissions: ['project:read', 'deployment:create'],
					platform: 'https://control.example.com',
					contentDomain: 'example.com',
				});
			},
			async (server) => {
				const client = new ApiClient({ baseUrl: baseUrl(server), token });
				const who = await client.whoami();
				expect(who.user).toEqual({
					id: 'usr_1',
					email: undefined,
					name: undefined,
				});
				expect(who.org).toEqual({
					id: 'org_1',
					slug: undefined,
					name: undefined,
					role: 'owner',
				});
				expect(who.permissions).toEqual(['project:read', 'deployment:create']);
				expect(who.platform).toBe('https://control.example.com');
				expect(who.contentDomain).toBe('example.com');
				expect(seen?.url).toBe(`${baseUrl(server)}/api/v1/whoami`);
				expect(seen?.authorization).toBe(`Bearer ${token}`);
				expect(seen?.origin).toBe(baseUrl(server));
			},
		);
	});

	test('maps API errors, suggestions and request ids to ApiError', async () => {
		await withServer(
			() =>
				new Response(
					JSON.stringify({
						error: 'conflict',
						message: '"demo" is already taken.',
						suggestions: ['demo-app', 'demo-site'],
					}),
					{
						status: 409,
						headers: { 'content-type': 'application/json', 'x-request-id': 'req_123' },
					},
				),
			async (server) => {
				const client = new ApiClient({ baseUrl: baseUrl(server), token });
				let caught: unknown;
				try {
					await client.createProject({ slug: 'demo' });
				} catch (error) {
					caught = error;
				}
				expect(caught).toBeInstanceOf(ApiError);
				const error = caught as ApiError;
				expect(error.status).toBe(409);
				expect(error.code).toBe('conflict');
				expect(error.message).toContain('already taken');
				expect(error.suggestions).toEqual(['demo-app', 'demo-site']);
				expect(error.requestId).toBe('req_123');
			},
		);
	});

	test('creates an upload, PUTs bytes with exactly the returned headers, then finalizes', async () => {
		let createBody: unknown;
		let upload: { method: string; headers: Headers; bytes: Uint8Array } | undefined;
		let finalizeBody: unknown;

		await withServer(
			async (request) => {
				const url = new URL(request.url);
				if (url.pathname === '/api/v1/uploads' && request.method === 'POST') {
					createBody = await request.json();
					return Response.json({
						uploadId: 'upl_1',
						url: `${url.origin}/objects/upl_1?sig=abc`,
						method: 'PUT',
						headers: { 'content-type': 'application/zip', 'x-test-header': 'yes' },
					});
				}
				if (url.pathname === '/objects/upl_1' && request.method === 'PUT') {
					upload = {
						method: request.method,
						headers: request.headers,
						bytes: new Uint8Array(await request.arrayBuffer()),
					};
					return new Response('', { status: 200 });
				}
				if (url.pathname === '/api/v1/uploads/upl_1/finalize' && request.method === 'POST') {
					finalizeBody = await request.json();
					return Response.json({
						deployment: {
							id: 'dep_1',
							shortId: 'abc123',
							status: 'active',
							url: 'https://demo.examplecloud.com',
							previewUrl: 'https://demo--abc123.examplecloud.com',
							message: 'first deploy',
						},
						project: {
							slug: 'demo',
							name: 'Demo',
							productionUrl: 'https://demo.examplecloud.com',
							productionDeploymentId: 'dep_1',
						},
						promoted: true,
						nextSteps: ['Roll back with yoal rollback demo'],
					});
				}
				return new Response('not found', { status: 404 });
			},
			async (server) => {
				const client = new ApiClient({ baseUrl: baseUrl(server), token });
				const bytes = new TextEncoder().encode('PK fake zip');
				const ticket = await client.createUpload({ project: 'demo', fileCount: 2, totalBytes: bytes.byteLength });
				expect(ticket.uploadId).toBe('upl_1');
				expect(ticket.method).toBe('PUT');

				await client.putUpload(ticket, bytes);
				expect(upload?.method).toBe('PUT');
				expect(upload?.headers.get('content-type')).toBe('application/zip');
				expect(upload?.headers.get('x-test-header')).toBe('yes');
				expect(upload?.headers.get('authorization')).toBeNull();
				expect(upload?.headers.get('origin')).toBeNull();
				expect([...(upload?.bytes ?? [])]).toEqual([...bytes]);

				const outcome = await client.finalizeUpload('upl_1', { project: 'demo', promote: false });
				expect(outcome.deployment?.id).toBe('dep_1');
				expect(outcome.previewUrl).toBe('https://demo--abc123.examplecloud.com');
				expect(outcome.productionUrl).toBe('https://demo.examplecloud.com');
				expect(outcome.promoted).toBe(true);
				expect(outcome.nextSteps).toEqual(['Roll back with yoal rollback demo']);

				expect(createBody).toEqual({ project: 'demo', fileCount: 2, totalBytes: bytes.byteLength });
				expect(finalizeBody).toEqual({
					uploadId: 'upl_1',
					project: 'demo',
					promote: false,
				});
			},
		);
	});
});
