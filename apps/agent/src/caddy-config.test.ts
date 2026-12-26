import { describe, expect, test } from 'bun:test';
import { desiredStateSchema, ingressDesiredSchema, type DesiredState } from '@yoal/contracts';
import {
	buildCaddyConfig,
	toSiteCompileInput,
} from './caddy-config.ts';

type Json = Record<string, unknown>;

const SHA = 'b'.repeat(64);

function state(): DesiredState {
	return desiredStateSchema.parse({
		version: 12,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: '2026-11-03T00:00:00.000Z',
		contentDomain: 'example.com',
		releases: [{ sha256: SHA, url: null, sizeBytes: 1, fileCount: 1, precompressed: true }],
		routes: [
			{
				projectId: 'prj_public',
				slug: 'public',
				host: 'public.example.com',
				deploymentId: 'dep_1',
				release: SHA,
				access: { mode: 'public', siteKey: 'public-site-key-0001', loginUrl: 'https://cloud.example.com/login' },
				accessMode: 'public',
				spa: false,
				cleanUrls: false,
				trailingSlash: 'ignore',
				notFound: null,
				redirects: [],
				headers: [],
			},
			{
				projectId: 'prj_secret',
				slug: 'secret',
				host: 'secret.example.com',
				deploymentId: 'dep_2',
				release: SHA,
				access: { mode: 'password', siteKey: 'secret-site-key-0001', loginUrl: 'https://cloud.example.com/login?project=prj_secret' },
				accessMode: 'password',
				spa: true,
				cleanUrls: true,
				trailingSlash: 'never',
				notFound: '/404.html',
				redirects: [{ from: '/old', to: '/new', status: 301 }],
				headers: [{ path: '/*', headers: { 'X-Test': 'yes' } }],
			},
		],
		revocations: [],
		hostRedirects: [{ host: 'old.example.com', to: 'https://public.example.com' }],
	});
}

function config(stateValue = state()): Json {
	return buildCaddyConfig({
		state: stateValue,
		listen: [':8080'],
		dataDir: '/data',
		agentSocket: '/run/yoal-agent/agent.sock',
		caddyAdminSocket: '/var/lib/caddy/admin.sock',
	});
}

function server(configValue: Json): Json {
	const apps = configValue.apps as Json;
	const http = apps.http as Json;
	const servers = http.servers as Json;
	return servers.content as Json;
}

function routes(configValue: Json): Json[] {
	return server(configValue).routes as Json[];
}

function collectHandlers(value: unknown, output: Json[] = []): Json[] {
	if (Array.isArray(value)) {
		for (const item of value) collectHandlers(item, output);
		return output;
	}
	if (typeof value !== 'object' || value === null) return output;
	const record = value as Json;
	if (typeof record.handler === 'string') output.push(record);
	for (const child of Object.values(record)) collectHandlers(child, output);
	return output;
}

describe('buildCaddyConfig', () => {
	test('keeps the admin API on the unix socket', () => {
		expect(config().admin).toEqual({ listen: 'unix//var/lib/caddy/admin.sock|0660' });
		expect(server(config()).listen).toEqual([':8080']);
	});

	test('adds forward_auth and site config for a protected route', () => {
		const route = routes(config()).find((candidate) => String(candidate['@id']).startsWith('site:prj_secret:'));
		expect(route).toBeDefined();
		const handlers = collectHandlers(route);
		const proxy = handlers.find((handler) => handler.handler === 'reverse_proxy');
		expect(proxy).toBeDefined();
		expect((proxy!.upstreams as Json[])[0]!.dial).toBe('unix//run/yoal-agent/agent.sock');
		expect((proxy!.rewrite as Json).uri).toBe('/_yoal/verify');
		expect(handlers.some((handler) => handler.handler === 'file_server' && handler.root === '/data/sites/prj_secret')).toBe(true);
		expect(handlers.some((handler) => handler.handler === 'rewrite' && handler.uri === '/index.html')).toBe(true);
		expect(
			handlers.some(
				(handler) =>
					handler.handler === 'static_response' &&
					JSON.stringify(handler.headers).includes('"/new"'),
			),
		).toBe(true);
		expect(handlers.some((handler) => handler.handler === 'headers' && JSON.stringify(handler).includes('X-Test'))).toBe(true);
	});

	test('configures ACME DNS-01 and a :80 redirect when TLS is enabled', () => {
		const compiled = buildCaddyConfig({
			state: state(),
			listen: [':443'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			tls: {
				email: 'ops@example.com',
				cloudflareApiToken: 'cf-token',
				subjects: ['*.example.com', 'example.com'],
			},
		});
		const content = server(compiled);
		expect(content.listen).toEqual([':443']);
		expect(content.automatic_https).toBeUndefined();

		const apps = compiled.apps as Json;
		const servers = (apps.http as Json).servers as Json;
		const redirect = servers.http_redirect as Json;
		expect(redirect.listen).toEqual([':80']);
		expect(collectHandlers(redirect).some((handler) => handler.status_code === 308)).toBe(true);

		const tls = apps.tls as Json;
		const automation = tls.automation as Json;
		const policy = (automation.policies as Json[])[0]!;
		expect(policy.subjects).toEqual(['*.example.com', 'example.com']);
		const issuer = (policy.issuers as Json[])[0]!;
		expect(issuer.module).toBe('acme');
		expect(issuer.email).toBe('ops@example.com');
		expect(JSON.stringify(issuer)).toContain('cf-token');
	});

	test('shared certificates replace per-node issuance with get_certificate and add the relay', () => {
		const tls = { email: 'ops@example.com', cloudflareApiToken: 'cf-token', subjects: ['*.example.com', 'example.com'] };
		const withShared = buildCaddyConfig({
			state: state(),
			listen: [':443'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			tls,
			certificateManager: { url: 'http://127.0.0.1:2020/pair?token=t', subjects: ['*.example.com', 'example.com', 'public.example.com'] },
			acmeRelays: [{ host: 'public.example.com', upstream: 'http://10.47.0.2:8089' }],
		});
		const policies = (((withShared.apps as Json).tls as Json).automation as Json).policies as Json[];
		// The manager owns its hosts outright: Caddy refuses a host named by two automation policies
		// ("cannot apply more than one automation policy to host"), so the ACME policy compiled from
		// `tls.subjects` (here wholly covered) is dropped rather than left to "lose" to it.
		expect(policies[0]).toEqual({
			subjects: ['*.example.com', 'example.com', 'public.example.com'],
			get_certificate: [{ via: 'http', url: 'http://127.0.0.1:2020/pair?token=t' }],
			// A dead-end issuer: a manager supplies the pair, and a failure must never reach a public CA.
			issuers: [{ module: 'acme', ca: 'https://127.0.0.1:9/no-issuance-here' }],
		});
		const named = policies.flatMap((policy) => (policy.subjects as string[] | undefined) ?? []);
		expect(named.length).toBe(new Set(named).size);
		// No policy without subjects either: that would be Caddy's catch-all.
		expect(policies.every((policy) => Array.isArray(policy.subjects) && (policy.subjects as string[]).length > 0)).toBe(true);
		// Automatic HTTPS leaves the manager's hosts alone, so a certificate this node issued before
		// shared mode cannot sit in Caddy's cache and win over the delivered pair.
		expect(server(withShared).automatic_https).toEqual({ skip_certificates: ['*.example.com', 'example.com', 'public.example.com'] });

		// A host the manager does not cover keeps its own ACME policy.
		const partial = buildCaddyConfig({
			state: state(),
			listen: [':443'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			tls,
			certificateManager: { url: 'http://127.0.0.1:2020/pair?token=t', subjects: ['*.example.com'] },
		});
		const partialPolicies = (((partial.apps as Json).tls as Json).automation as Json).policies as Json[];
		expect(partialPolicies.map((policy) => policy.subjects)).toEqual([['*.example.com'], ['example.com']]);

		// HTTP-01 always arrives on :80, so the relay belongs to the plain server, not content :443.
		const servers = (((withShared.apps as Json).http as Json).servers as Json);
		const relay = ((servers.http_redirect as Json).routes as Json[])[0]!;
		expect(routes(withShared).some((route) => String(route['@id']).startsWith('acme-relay:'))).toBe(false);
		expect(relay['@id']).toBe('acme-relay:public.example.com');
		expect(relay.terminal).toBe(true);
		expect(relay.match).toEqual([{ host: ['public.example.com'], path: ['/.well-known/acme-challenge/*'] }]);
		const proxy = (relay.handle as Json[])[0]!;
		expect(proxy).toMatchObject({ handler: 'reverse_proxy', upstreams: [{ dial: '10.47.0.2:8089' }] });

		// Flag off: no manager, no relay, exactly the config compiled before this lane.
		const plain = buildCaddyConfig({
			state: state(),
			listen: [':443'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			tls: { ...tls },
		});
		expect(JSON.stringify(plain)).not.toContain('get_certificate');
		expect(JSON.stringify(plain)).not.toContain('acme-relay:');
	});

	test('toSiteCompileInput refuses unsafe project ids', () => {
		const route = state().routes[0]!;
		expect(() =>
			toSiteCompileInput({ ...route, projectId: '../escape' }, { dataDir: '/data', agentSocket: '/sock' }),
		).toThrow(/Invalid project id/);
	});
});

describe('per-deployment roots, worker routes and logging', () => {

	test('error pages only answer real 404s so protected sites fail closed', () => {
		const errorRoutes = (server(config()).errors as Json).routes as Json[];
		const notFound = errorRoutes.find((route) => route['@id'] === 'error:secret.example.com')!;
		expect(JSON.stringify(notFound.match)).toContain('{http.error.status_code} in [404]');
	});

	test('a protected copy lets only an overlay health probe past the access check (F7 review)', () => {
		// The node holding a copy of a spread app: its route has the app's health path but no
		// upstreams, and its desired state carries the overlay it is on.
		const value = state();
		value.routes[1] = { ...value.routes[1]!, upstream: '127.0.0.1:19002', healthPath: '/healthz' };
		value.wireguard = {
			mode: 'yoal',
			address: '10.47.1.3',
			cidr: '10.47.0.0/16',
			mtu: 1380,
			listenPort: 51820,
			peers: [],
			routes: [],
			machineSubnet: null,
		};
		const authRunsFor = (compiled: Json, request: { method: string; path: string; remoteIp: string; headers?: Record<string, string> }) => {
			const route = routes(compiled).find((entry) => JSON.stringify(entry.match).includes('secret.example.com'))!;
			const subroutes = ((route.handle as Json[])[0]!.routes as Json[]);
			const auth = subroutes.find((sub) => JSON.stringify(sub.handle).includes('/_yoal/verify'))!;
			// The access check itself has no exceptions: only a terminal probe route before it can answer.
			expect(auth.match).toBeUndefined();
			const probeRoute = subroutes.find((sub) => JSON.stringify(sub.match ?? '').includes('client_ip'));
			if (!probeRoute) return true;
			expect(subroutes.indexOf(probeRoute)).toBeLessThan(subroutes.indexOf(auth));
			expect(probeRoute.terminal).toBe(true);
			// Whatever matched, the app is asked for exactly the health path and only its status returns.
			expect((probeRoute.handle as Json[])[0]).toEqual({ handler: 'rewrite', uri: '/healthz?' });
			const [inner] = probeRoute.match as Array<Record<string, any>>;
			const inCidr = (ip: string, cidr: string) => {
				const [base, bits] = cidr.split('/');
				const toInt = (value: string) => value.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
				const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
				return (toInt(ip) & mask) === (toInt(base!) & mask);
			};
			const matched =
				inner!.method.includes(request.method) &&
				inner!.path.some((path: string) => path.toLowerCase() === request.path.toLowerCase()) &&
				new RegExp(inner!.path_regexp.pattern).test(request.path) &&
				// No trusted proxies in this state, so the resolved client address is the peer.
				inner!.client_ip.ranges.some((range: string) => inCidr(request.remoteIp, range));
			return !matched;
		};
		const compiled = config(value);
		const probe = { method: 'GET', path: '/healthz', remoteIp: '10.47.1.2' };
		expect(authRunsFor(compiled, probe)).toBe(false);
		expect(authRunsFor(compiled, { ...probe, method: 'HEAD' })).toBe(false);
		// Anything else still needs a session.
		expect(authRunsFor(compiled, { ...probe, method: 'POST' })).toBe(true);
		expect(authRunsFor(compiled, { ...probe, path: '/healthz/x' })).toBe(true);
		expect(authRunsFor(compiled, { ...probe, path: '/HEALTHZ' })).toBe(true);
		expect(authRunsFor(compiled, { ...probe, path: '/' })).toBe(true);
		expect(authRunsFor(compiled, { ...probe, remoteIp: '203.0.113.9' })).toBe(true);
		// A forwarded header is read only through Caddy's trusted-proxy resolver; this state has no
		// trusted proxies, so the resolved client address is still the peer.
		expect(JSON.stringify(compiled)).toContain('"client_ip":');
		expect(JSON.stringify(compiled)).not.toMatch(/X-Forwarded-For|trusted_proxies/i);
		// The public route is untouched, and a node without a managed overlay exempts nothing.
		expect(authRunsFor(config({ ...value, wireguard: undefined }), probe)).toBe(true);
		expect(authRunsFor(config({ ...value, wireguard: { ...value.wireguard!, mode: 'external', cidr: null } }), probe)).toBe(true);
	});

	test('refuses a non-loopback gateway listener', () => {
		const value = state();
		value.storageGateway = { listen: ':8081', routes: [] };
		expect(() => config(value)).toThrow(/loopback/);
		value.storageGateway = { listen: '0.0.0.0:8081', routes: [] };
		expect(() => config(value)).toThrow(/loopback/);
	});
});

describe('function routes (D110)', () => {

	/** A state whose production (`prj_public`) or protected (`prj_secret`) route is a function. */
	function functionState(
		options: {
			assetsDirectory?: string | null;
			runWorkerFirst?: string[];
			protectedRoute?: boolean;
			/** Phase 4: replica sockets for a scaled stateless function. */
			upstreams?: string[];
		} = {},
	): DesiredState {
		const value = state();
		const index = options.protectedRoute ? 1 : 0;
		const route = value.routes[index]!;
		value.routes[index] = {
			...route,
			upstream: `unix//run/yoal-workloads/${route.projectId}.sock`,
			function: {
				assetsDirectory: options.assetsDirectory === undefined ? 'public' : options.assetsDirectory,
				runWorkerFirst: options.runWorkerFirst ?? [],
				...(options.upstreams ? { upstreams: options.upstreams } : {}),
			},
		};
		return value;
	}

	function siteRoute(compiled: Json, host: string): Json {
		const route = routes(compiled).find((candidate) =>
			JSON.stringify(candidate.match ?? null).includes(`"${host}"`),
		);
		expect(route).toBeDefined();
		return route!;
	}

	/** The routes inside the site's `subroute`, in evaluation order. */
	function innerRoutes(route: Json): Json[] {
		const outer = (route.handle as Json[])[0]!;
		expect(outer.handler).toBe('subroute');
		return outer.routes as Json[];
	}

	function handlerNames(route: Json): string[] {
		return innerRoutes(route).map((inner) => String((inner.handle as Json[])[0]!.handler));
	}

	test('a protected function route authenticates before anything is served', () => {
		const compiled = config(functionState({ protectedRoute: true, runWorkerFirst: ['/api/*'] }));
		const route = siteRoute(compiled, 'secret.example.com');
		expect(handlerNames(route)).toEqual([
			'reverse_proxy',
			'headers',
			'static_response',
			'headers',
			'reverse_proxy',
			'file_server',
			'reverse_proxy',
		]);

		const auth = (innerRoutes(route)[0]!.handle as Json[])[0]!;
		expect((auth.upstreams as Json[])[0]!.dial).toBe('unix//run/yoal-agent/agent.sock');
		expect((auth.rewrite as Json).uri).toBe('/_yoal/verify');
		expect((auth.headers as Json).request).toEqual({
			set: { 'X-Forwarded-Uri': ['{http.request.uri}'], 'X-Yoal-Project': ['{http.request.host}'] },
		});

		const set = (((innerRoutes(route)[1]!.handle as Json[])[0]!.response as Json).set as Json);
		expect(set['X-Robots-Tag']).toEqual(['noindex']);
		expect(set['Cache-Control']).toEqual(['private']);
		// The `_redirects` rule precedes the custom `_headers` rule, as on the static tier.
		expect(innerRoutes(route)[2]!.match).toEqual([{ path: ['/old'] }]);
		expect(
			((innerRoutes(route)[3]!.handle as Json[])[0]!.response as Json).set,
		).toEqual({ 'X-Test': ['yes'] });
		// Production follows the project symlink, previews their own release.
		expect(String(JSON.stringify(innerRoutes(route)[5]!.match))).toContain('/data/sites/prj_secret/public');
	});
});

describe('unavailable routes (D225)', () => {
	test('a route the control plane marked unavailable serves the 503 page: no proxy, no release files', () => {
		const value = state();
		value.routes[0] = {
			...value.routes[0]!,
			upstream: 'unix//run/yoal/route-unavailable.sock',
			unavailable: 'Port 3000 on this node belongs to another app.',
		};
		const compiled = routes(config(value));
		expect(compiled.some((route) => String(route['@id']).startsWith('site:prj_public:'))).toBe(false);
		const blocked = compiled.find((route) => route['@id'] === 'unavailable:public.example.com');
		expect(blocked).toBeDefined();
		const handlers = collectHandlers(blocked);
		expect(handlers.some((handler) => handler.handler === 'reverse_proxy')).toBe(false);
		expect(handlers.some((handler) => handler.handler === 'file_server')).toBe(false);
		expect(handlers.some((handler) => handler.status_code === 503)).toBe(true);
		// The other site is untouched.
		expect(compiled.some((route) => String(route['@id']).startsWith('site:prj_secret:'))).toBe(true);
	});
});

describe('request ids (docs/LOGS.md LP6)', () => {
	function withRequestIds(value: DesiredState, extra: Partial<Parameters<typeof buildCaddyConfig>[0]> = {}): Json {
		return buildCaddyConfig({
			state: value,
			listen: [':8080'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			requestIds: true,
			...extra,
		});
	}

	function requestIdHandler(route: Json | undefined): Json {
		const first = (route?.handle as Json[] | undefined)?.[0];
		expect(first?.handler).toBe('subroute');
		return first!;
	}

	test('an incoming id is kept only from a trusted proxy or the node overlay', () => {
		const value = state();
		value.wireguard = { mode: 'managed', address: '10.47.0.2', cidr: '10.47.0.0/22', mtu: 1420, listenPort: 51820, peers: [], routes: [], machineSubnet: null } as never;
		const compiled = withRequestIds(value, {
			ingress: ingressDesiredSchema.parse({ trustedProxies: ['203.0.113.0/24'] }),
			ingressHealthDir: '/run/yoal/health',
		});
		const site = routes(compiled).find((route) => String(route['@id']).startsWith('site:prj_public:'));
		const [assign] = requestIdHandler(site).routes as Json[];
		expect(assign!.match).toEqual([
			{ not: [{ remote_ip: { ranges: ['203.0.113.0/24', '10.47.0.0/22'] }, header: { 'X-Request-Id': ['*'] } }] },
		]);
	});
});

describe('direct uploads (D521)', () => {
	function build(uploadHost: string | undefined, platform?: { host: string; upstream: string }): Json[] {
		const value = state();
		if (uploadHost) value.uploadHost = uploadHost;
		return routes(
			buildCaddyConfig({
				state: value,
				listen: [':8080'],
				dataDir: '/data',
				agentSocket: '/run/yoal-agent/agent.sock',
				caddyAdminSocket: '/var/lib/caddy/admin.sock',
				...(platform ? { platform } : {}),
			}),
		);
	}
	const find = (all: Json[], id: string) => all.find((route) => route['@id'] === id);

	test('serves only the signed object paths, through the platform upstream', () => {
		const all = build('uploads.example.com', { host: 'control.example.net', upstream: 'unix//run/yoal/control.sock' });
		const route = find(all, 'direct-uploads')!;
		const [match] = route.match as Array<{ host: string[]; path_regexp: { pattern: string } }>;
		expect(match!.host).toEqual(['uploads.example.com']);
		const pattern = new RegExp(match!.path_regexp.pattern);
		for (const path of ['/api/objects/uploads/a.zip', '/api/backup-targets/bt_1/objects/db/a.dump']) expect(pattern.test(path)).toBe(true);
		for (const path of ['/', '/login', '/api/v1/projects', '/api/objects', '/api/backup-targets/bt_1', '/x/api/objects/a']) expect(pattern.test(path)).toBe(false);
		expect(route.handle).toEqual(find(all, 'platform')!.handle);
	});

	test('keeps the TLS relay of an ingress that does not run the control plane', () => {
		const all = build('uploads.example.com', { host: 'control.example.net', upstream: 'https://203.0.113.1' });
		const proxy = (find(all, 'direct-uploads')!.handle as Json[]).find((handler) => handler.handler === 'reverse_proxy')!;
		expect(proxy.upstreams).toEqual([{ dial: '203.0.113.1:443' }]);
		expect((proxy.transport as Json).tls).toEqual({ server_name: 'control.example.net' });
	});

	test('adds nothing while off, or on a node without the platform route', () => {
		expect(find(build(undefined, { host: 'control.example.net', upstream: 'unix//run/yoal/control.sock' }), 'direct-uploads')).toBeUndefined();
		expect(find(build('uploads.example.com'), 'direct-uploads')).toBeUndefined();
	});
});

describe('ingress-set overlay listener', () => {
	function servers(compiled: Json): Json {
		return ((compiled.apps as Json).http as Json).servers as Json;
	}

	function withIngress(tls: boolean): Json {
		const value = state();
		value.wireguard = { mode: 'managed', address: '10.47.1.2', cidr: '10.47.0.0/22', mtu: 1420, listenPort: 51820, peers: [], routes: [], machineSubnet: null } as never;
		return buildCaddyConfig({
			state: value,
			listen: tls ? [':443', '10.47.1.2:8080'] : [':8080', '10.47.1.2:8080'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			ingress: ingressDesiredSchema.parse({
				trustedProxies: ['203.0.113.0/24'],
				proxyProtocol: 'v2',
				listeners: tls ? [':443', '10.47.1.2:8080'] : ['10.47.1.2:8080'],
			}),
			ingressHealthDir: '/run/yoal/health',
			...(tls ? { tls: { email: 'ops@example.com', cloudflareApiToken: 'cf-token', subjects: ['*.example.com', 'example.com'] } } : {}),
		});
	}

	test('with TLS the overlay listener is its own plain-HTTP server with the same routes', () => {
		const all = servers(withIngress(true));
		const content = all.content as Json;
		const overlay = all.overlay as Json;
		expect(content.listen).toEqual([':443']);
		expect(overlay.listen).toEqual(['10.47.1.2:8080']);
		expect(overlay.automatic_https).toEqual({ disable: true });
		// Same routes; Caddy needs every `@id` unique across servers, so the copy's are prefixed.
		const strip = (value: unknown): string => JSON.stringify(value).replaceAll('"@id":"overlay:', '"@id":"');
		expect(strip(overlay.routes)).toBe(JSON.stringify(content.routes));
		const ids = JSON.stringify(all).match(/"@id":"[^"]+"/g) ?? [];
		expect(ids.length).toBeGreaterThan(0);
		expect(new Set(ids).size).toBe(ids.length);
		expect(overlay.listener_wrappers).toBeUndefined();
		expect(overlay.tls_connection_policies).toBeUndefined();
		// The ingress that terminated TLS is a trusted proxy, so X-Forwarded-Proto survives the hop.
		expect(overlay.trusted_proxies).toEqual({ source: 'static', ranges: ['203.0.113.0/24', '10.47.0.0/22'] });
	});

	test('the overlay copy of the platform route keeps the peer ingress X-Forwarded-Proto', () => {
		const value = state();
		const compiled = buildCaddyConfig({
			state: value,
			listen: [':443', '10.47.1.1:8080'],
			dataDir: '/data',
			agentSocket: '/run/yoal-agent/agent.sock',
			caddyAdminSocket: '/var/lib/caddy/admin.sock',
			ingress: ingressDesiredSchema.parse({ listeners: [':443', '10.47.1.1:8080'] }),
			ingressHealthDir: '/run/yoal/health',
			tls: { email: 'ops@example.com', subjects: ['*.example.com'] },
			platform: { host: 'cloud.example.com', upstream: 'unix//run/yoal/control.sock' },
		});
		const proto = (name: string) => {
			const route = ((servers(compiled)[name] as Json).routes as Json[]).find((entry) => String(entry['@id']).endsWith('platform'));
			const proxy = (route!.handle as Json[]).find((handler) => handler.handler === 'reverse_proxy')!;
			return ((proxy.headers as Json).request as { set: Record<string, string[]> }).set['X-Forwarded-Proto'];
		};
		expect(proto('content')).toEqual(['{http.request.scheme}']);
		expect(proto('overlay')).toEqual(['{http.request.header.X-Forwarded-Proto}']);
	});

	test('without TLS the content server keeps every listener', () => {
		const all = servers(withIngress(false));
		expect(all.overlay).toBeUndefined();
		expect((all.content as Json).listen).toEqual([':8080', '10.47.1.2:8080']);
	});
});
