import { describe, expect, test } from 'bun:test';
import { CONTAINER_CONSOLE_TOKEN_HEADER, ForbiddenError, type Principal } from '@yoal/contracts';
import { handleContainerConsole, type ContainerConsoleDeps } from './container-console.js';

const principal = {
	kind: 'user',
	userId: 'user_1',
	orgId: 'org_1',
	permissions: new Set()
} as unknown as Principal;

function setup(
	options: {
		refuse?: boolean;
		upstream?: (url: string, init: RequestInit) => Response;
		uploads?: { maxBytes: number };
	} = {}
) {
	const seen: Array<{ url: string; init: RequestInit }> = [];
	const records: unknown[] = [];
	const deps: ContainerConsoleDeps = {
		console: {
			enabled: () => true,
			endpoint: (_principal, _slug, scope) => {
				if (options.refuse) throw new ForbiddenError('container:exec');
				return {
					token: 'cc1.secret-token.sig',
					host: 'n-edge.console.internal',
					nodeId: 'node_edge',
					desiredId: 'wld_app',
					projectId: 'prj_1',
					scopes: [scope],
					expiresAt: Date.now() + 300_000
				};
			},
			targets: () => [
				{ replica: null, nodeId: 'node_edge', nodeName: 'edge', desiredId: 'wld_app' }
			],
			record: (_principal, _slug, activity, result, error) =>
				records.push(result === 'error' ? { ...activity, result, error } : activity),
			restart: () => ({ generation: 3 })
		},
		gatewayPort: () => 8082,
		...(options.uploads ? { uploads: options.uploads } : {}),
		fetch: (async (url: string, init: RequestInit) => {
			seen.push({ url, init });
			return (
				options.upstream?.(url, init) ?? Response.json({ ok: true, container: { id: 'wld_app' } })
			);
		}) as unknown as typeof fetch
	};
	const call = (
		op: string,
		init: RequestInit = {},
		query = '',
		who: Principal | null = principal
	) => {
		const url = new URL(`http://control.test/projects/app/container/${op}${query}`);
		return handleContainerConsole(deps, {
			principal: who ?? undefined,
			slug: 'app',
			op,
			request: new Request(url, init),
			url
		});
	};
	return { call, seen, records };
}

describe('handleContainerConsole', () => {
	test('adds the token on the gateway hop only', async () => {
		const { call, seen } = setup();
		const response = await call('inspect');
		const text = await response.text();
		expect(response.status).toBe(200);
		expect(text).not.toContain('secret-token');
		expect(seen[0]!.url).toBe('http://127.0.0.1:8082/v1/inspect');
		const headers = new Headers(seen[0]!.init.headers);
		expect(headers.get('host')).toBe('n-edge.console.internal');
		expect(headers.get(CONTAINER_CONSOLE_TOKEN_HEADER)).toBe('cc1.secret-token.sig');
		expect(JSON.parse(text).targets).toHaveLength(1);
	});

	test('refuses without a user or permission', async () => {
		const { call } = setup({ refuse: true });
		expect((await call('exec', { method: 'POST', body: '{}' })).status).toBe(403);
		expect((await setup().call('inspect', {}, '', null)).status).toBe(401);
	});

	test('validates paths and audits downloads with a safe file name', async () => {
		const { call, seen, records } = setup({
			upstream: () =>
				new Response('bytes', {
					headers: { 'content-length': '5', 'x-yoal-file-name': encodeURIComponent('a"b.txt') }
				})
		});
		expect((await call('files', {}, '?path=relative')).status).toBe(400);
		const download = await call('files/download', {}, '?path=/data/a.txt');
		expect(download.headers.get('content-disposition')).toContain('filename="a_b.txt"');
		expect(await download.text()).toBe('bytes');
		expect(seen.at(-1)!.url).toBe('http://127.0.0.1:8082/v1/files/download?path=%2Fdata%2Fa.txt');
		expect(records).toEqual([
			{ op: 'files.download', path: '/data/a.txt', sizeBytes: 5, replica: null }
		]);
	});

	test('uploads only where the deps allow them (a cloud shell, D468)', async () => {
		const body = { method: 'POST', body: 'hello', headers: { 'content-length': '5' } };
		expect((await setup().call('files/upload', body, '?path=/home/yoal/a.txt')).status).toBe(404);
	});

	test('streams an upload with its declared size and audits it', async () => {
		const { call, seen, records } = setup({
			uploads: { maxBytes: 10 },
			upstream: () => Response.json({ ok: true, file: { path: '/home/yoal/a.txt', sizeBytes: 5 } })
		});
		const response = await call(
			'files/upload',
			{ method: 'POST', body: 'hello', headers: { 'content-length': '5' } },
			'?path=/home/yoal/a.txt&overwrite=1'
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ file: { path: '/home/yoal/a.txt', sizeBytes: 5 } });
		expect(seen.at(-1)!.url).toBe(
			'http://127.0.0.1:8082/v1/files/upload?path=%2Fhome%2Fyoal%2Fa.txt&size=5&overwrite=1'
		);
		expect(seen.at(-1)!.init.method).toBe('POST');
		expect(records).toEqual([
			{ op: 'files.upload', path: '/home/yoal/a.txt', sizeBytes: 5, overwrite: true, replica: null }
		]);
	});

	test('refuses an upload over the cap or without a length before the node sees it', async () => {
		const { call, seen } = setup({ uploads: { maxBytes: 4 } });
		const big = await call(
			'files/upload',
			{ method: 'POST', body: 'hello', headers: { 'content-length': '5' } },
			'?path=/home/yoal/a.txt'
		);
		expect(big.status).toBe(413);
		const relative = await call(
			'files/upload',
			{ method: 'POST', body: 'hi', headers: { 'content-length': '2' } },
			'?path=a.txt'
		);
		expect(relative.status).toBe(400);
		expect(seen).toHaveLength(0);
	});

	test('a refused upload is audited as an error with the node\'s message', async () => {
		const { call, records } = setup({
			uploads: { maxBytes: 10 },
			upstream: () => Response.json({ error: '/home/yoal/a.txt already exists' }, { status: 409 })
		});
		const response = await call(
			'files/upload',
			{ method: 'POST', body: 'hi', headers: { 'content-length': '2' } },
			'?path=/home/yoal/a.txt'
		);
		expect(response.status).toBe(409);
		expect(((await response.json()) as { message: string }).message).toBe(
			'/home/yoal/a.txt already exists'
		);
		expect(records).toEqual([
			{
				op: 'files.upload',
				path: '/home/yoal/a.txt',
				sizeBytes: 2,
				overwrite: false,
				replica: null,
				result: 'error',
				error: '/home/yoal/a.txt already exists'
			}
		]);
	});
});
