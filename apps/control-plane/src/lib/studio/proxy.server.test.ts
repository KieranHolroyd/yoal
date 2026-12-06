import { describe, expect, test } from 'bun:test';
import { STUDIO_SESSION_HEADER, STUDIO_TOKEN_HEADER, type Principal } from '@yoal/contracts';
import { NDJSON_CONTENT_TYPE } from '@yoal/studio/protocol';
import {
	handleStudioCall,
	type StudioActivity,
	type StudioEndpoint,
	type StudioProxyDeps
} from './proxy.server.ts';

const TOKEN = 'tok_super_secret_value_1234567890';

const endpoint: StudioEndpoint = {
	sessionId: 'dss_abcdefghijklmnop',
	token: TOKEN,
	host: 'n-abc.studio.internal',
	nodeId: 'node_abc',
	engine: 'postgres',
	readOnly: true,
	expiresAt: '2026-11-06T12:00:00.000Z'
};

const user = { kind: 'user', userId: 'u1', orgId: 'o1', role: 'owner' } as unknown as Principal;
const apiKey = { ...user, kind: 'apiKey' } as unknown as Principal;

interface Dial {
	url: string;
	init: RequestInit;
}

function setup(
	options: {
		endpoint?: Partial<StudioEndpoint>;
		upstream?: (dial: Dial) => Response | Promise<Response>;
		endpointError?: Error;
		enabled?: boolean;
	} = {}
) {
	const dials: Dial[] = [];
	const activity: StudioActivity[] = [];
	const deps: StudioProxyDeps = {
		enabled: () => options.enabled ?? true,
		studio: {
			endpoint: () => {
				if (options.endpointError) throw options.endpointError;
				return { ...endpoint, ...options.endpoint };
			},
			recordActivity: (_principal, _name, entry) => {
				activity.push(entry);
			}
		},
		gatewayPort: () => 8082,
		fingerprint: (input) => `fp:${input.length}`,
		fetch: (async (url: string | URL | Request, init?: RequestInit) => {
			const dial = { url: String(url), init: init ?? {} };
			dials.push(dial);
			return options.upstream
				? options.upstream(dial)
				: Response.json({ nodes: [] }, { headers: { 'content-type': 'application/json' } });
		}) as typeof fetch
	};
	return { deps, dials, activity };
}

function request(body: unknown, init: RequestInit = {}): Request {
	return new Request('http://yoal.test/databases/app-db/studio/api/x', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
		...init
	});
}

async function call(
	deps: StudioProxyDeps,
	op: string,
	body: unknown,
	extra: { principal?: Principal; request?: Request } = {}
) {
	return handleStudioCall(deps, {
		principal: 'principal' in extra ? extra.principal : user,
		name: 'app-db',
		op,
		request: extra.request ?? request(body)
	});
}

async function errorCode(response: Response): Promise<string> {
	const body = (await response.json()) as { error: { code: string } };
	return body.error.code;
}

describe('studio proxy: refusals', () => {
	test('an API key is refused', async () => {
		const { deps, dials } = setup();
		const response = await call(deps, 'info', {}, { principal: apiKey });
		expect(response.status).toBe(403);
		expect(await errorCode(response)).toBe('forbidden');
		expect(dials).toHaveLength(0);
	});

	test('no principal is a 401', async () => {
		const { deps } = setup();
		const response = await call(deps, 'info', {}, { principal: undefined });
		expect(response.status).toBe(401);
	});

	test('apply in a read-only session is refused without dialling', async () => {
		const { deps, dials, activity } = setup();
		const response = await call(deps, 'apply', {
			object: { path: ['public', 'users'], kind: 'table' },
			changes: [{ op: 'delete', key: { id: 1 } }]
		});
		expect(response.status).toBe(403);
		expect(await errorCode(response)).toBe('read_only');
		expect(dials).toHaveLength(0);
		expect(activity).toHaveLength(0);
	});

	test('alter in a read-only session is refused without dialling, dry runs included', async () => {
		const { deps, dials, activity } = setup();
		for (const dryRun of [true, false]) {
			const response = await call(deps, 'alter', {
				change: { op: 'drop', object: { path: ['public', 'users'], kind: 'table' } },
				dryRun
			});
			expect(response.status).toBe(403);
			expect(await errorCode(response)).toBe('read_only');
		}
		expect(dials).toHaveLength(0);
		expect(activity).toHaveLength(0);
	});

	test('alter refuses a column type that could smuggle SQL', async () => {
		const { deps, dials } = setup({ endpoint: { readOnly: false } });
		for (const type of ['int; drop table users', 'text --', "enum('a';')"]) {
			const response = await call(deps, 'alter', {
				change: {
					op: 'add-column',
					object: { path: ['public', 'users'], kind: 'table' },
					column: { name: 'x', type }
				}
			});
			expect(response.status).toBe(400);
			expect(await errorCode(response)).toBe('bad_request');
		}
		const response = await call(deps, 'alter', {
			change: {
				op: 'add-column',
				object: { path: ['public', 'users'], kind: 'table' },
				column: { name: 'x', type: 'text', default: { expression: 'now()); drop table users; --' } }
			}
		});
		expect(response.status).toBe(400);
		expect(dials).toHaveLength(0);
	});
});

describe('studio proxy: dialling', () => {
	test('sends Host, session and token upstream with a re-serialised body', async () => {
		const { deps, dials } = setup();
		const response = await call(deps, 'tree', { path: ['public'], extra: 'dropped' });
		expect(response.status).toBe(200);
		expect(dials).toHaveLength(1);
		const [dial] = dials;
		expect(dial!.url).toBe('http://127.0.0.1:8082/v1/tree');
		expect(dial!.init.method).toBe('POST');
		const headers = new Headers(dial!.init.headers);
		expect(headers.get('host')).toBe(endpoint.host);
		expect(headers.get('content-type')).toBe('application/json');
		expect(headers.get(STUDIO_SESSION_HEADER)).toBe(endpoint.sessionId);
		expect(headers.get(STUDIO_TOKEN_HEADER)).toBe(TOKEN);
		// Unknown keys are stripped: only schema-checked protocol reaches the node.
		expect(dial!.init.body).toBe(JSON.stringify({ path: ['public'] }));
	});

	test('never echoes the token or upstream cookies back to the browser', async () => {
		const { deps } = setup({
			upstream: () =>
				new Response(JSON.stringify({ nodes: [] }), {
					headers: {
						'content-type': 'application/json',
						'set-cookie': 'studio=1',
						connection: 'keep-alive',
						[STUDIO_TOKEN_HEADER]: TOKEN,
						'x-upstream': TOKEN
					}
				})
		});
		const response = await call(deps, 'tree', { path: [] });
		const text = await response.text();
		expect(text).not.toContain(TOKEN);
		for (const [name, value] of response.headers) {
			expect(value).not.toContain(TOKEN);
			expect(name).not.toBe('set-cookie');
			expect(name).not.toBe('connection');
		}
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('content-type')).toBe('application/json');
	});
});

describe('studio proxy: audit', () => {
	test('run records a fingerprint and the mode, never the SQL', async () => {
		const sql = "select * from users where email = 'secret@example.com'";
		const { deps, activity, dials } = setup({
			upstream: () => new Response('', { headers: { 'content-type': NDJSON_CONTENT_TYPE } })
		});
		await call(deps, 'run', { input: sql });
		expect(activity).toEqual([{ op: 'run', fingerprint: `fp:${sql.length}`, readOnly: true }]);
		expect(JSON.stringify(activity)).not.toContain('secret@example.com');
		expect(dials).toHaveLength(1);
	});
});
