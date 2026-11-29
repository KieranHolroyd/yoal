import { describe, expect, test } from 'bun:test';
import { compileCaddyConfig, compilePattern, compileSiteRoute, compileTarget, parseSiteConfig } from './index.ts';
import type { SiteCompileInput } from './compile.ts';

const file = (text: string) => new TextEncoder().encode(text);

describe('parseSiteConfig', () => {
	test('parses yoal.json, _redirects and _headers', () => {
		const parsed = parseSiteConfig({
			'yoal.json': file(JSON.stringify({ spa: true, cleanUrls: true, trailingSlash: 'never', notFound: '/404.html' })),
			_redirects: file('# comment\n/old /new 301\n/legacy/* /posts/:splat 302\n/api /api.html 200\n'),
			_headers: file('/assets/*\n  Cache-Control: public, max-age=31536000\n  X-Test: yes\n\n/*\n  X-Frame-Options: DENY\n'),
		});
		expect(parsed.config).toEqual({ spa: true, cleanUrls: true, trailingSlash: 'never', notFound: '/404.html' });
		expect(parsed.redirects).toHaveLength(3);
		expect(parsed.redirects[1]).toEqual({ from: '/legacy/*', to: '/posts/:splat', status: 302 });
		expect(parsed.headers[0]?.path).toBe('/assets/*');
		expect(parsed.headers[0]?.headers['X-Test']).toBe('yes');
		expect(parsed.headers[1]?.headers['X-Frame-Options']).toBe('DENY');
	});

	test('reads skiff.json from projects deployed before the Yoal rename', () => {
		const parsed = parseSiteConfig({
			'skiff.json': file(JSON.stringify({ spa: true, notFound: '/index.html' })),
		});
		expect(parsed.config).toEqual({ spa: true, cleanUrls: false, trailingSlash: 'ignore', notFound: '/index.html' });
	});

	test('defaults are safe (no SPA, no clean URLs)', () => {
		expect(parseSiteConfig({}).config).toEqual({
			spa: false,
			cleanUrls: false,
			trailingSlash: 'ignore',
			notFound: null,
		});
	});

	test('rejects unsupported redirect statuses with a line number', () => {
		expect(() => parseSiteConfig({ _redirects: file('/a /b 999\n') })).toThrow(/999/);
		try {
			parseSiteConfig({ _redirects: file('/a /b 999\n') });
		} catch (error) {
			const issue = (error as { issues: Array<{ line?: number }> }).issues[0];
			expect(issue?.line).toBe(1);
		}
	});

	test('rejects traversal and dangling splats', () => {
		expect(() => parseSiteConfig({ _redirects: file('../etc /x 301\n') })).toThrow();
		expect(() => parseSiteConfig({ _redirects: file('/a/*/b /x 301\n') })).toThrow(/only allowed at the end/);
	});

	test('rejects invalid JSON in yoal.json', () => {
		expect(() => parseSiteConfig({ 'yoal.json': file('{nope') })).toThrow(/Invalid JSON/);
	});

	test('rejects header lines before a path', () => {
		expect(() => parseSiteConfig({ _headers: file('  X-Test: yes\n') })).toThrow(/before any path/);
	});
});

describe('pattern compiler', () => {
	test('literal paths are anchored', () => {
		expect(compilePattern('/about').regex).toBe('^/about$');
		expect(compilePattern('/about').groups).toEqual([]);
	});

	test('placeholders and splats become named groups', () => {
		const compiled = compilePattern('/posts/:id/*');
		expect(compiled.regex).toBe('^/posts/(?P<id>[^/]+)/(?P<splat>.*)$');
		expect(compiled.groups).toEqual([
			{ name: 'id', splat: false },
			{ name: 'splat', splat: true },
		]);
	});

	test('targets become Caddy placeholders', () => {
		expect(compileTarget('/posts/:id')).toBe('/posts/{http.regexp.id}');
		expect(compileTarget('/new/*')).toBe('/new/{http.regexp.splat}');
	});
});

const base: SiteCompileInput = {
	host: 'blog.example.dev',
	projectId: 'prj_1',
	releasePath: '/srv/releases/abc',
	agentSocket: '/run/yoal-agent/agent.sock',
	accessMode: 'public',
	site: { spa: false, cleanUrls: false, trailingSlash: 'ignore', notFound: '/404.html' },
	redirects: [{ from: '/old', to: '/new', status: 301 }],
	headers: [{ path: '/*', headers: { 'X-Frame-Options': 'DENY' } }],
	loginUrl: 'https://control.example.dev/_yoal/site-login',
};

describe('compileSiteRoute', () => {
	test('public sites skip forward_auth', () => {
		const route = compileSiteRoute(base);
		expect(route['@id']).toBe('site:prj_1:blog.example.dev:blog.example.dev');
		expect(route.match).toEqual([{ host: ['blog.example.dev'] }]);
		const json = JSON.stringify(route);
		expect(json).not.toContain('reverse_proxy');
		expect(json).toContain('file_server');
		expect(json).toContain('Strict-Transport-Security');
	});

	test('multi-node replicas list every upstream in one reverse_proxy', () => {
		const route = compileSiteRoute({
			...base,
			upstreams: ['10.47.1.2:8080', '10.47.1.3:8080'],
			healthPath: '/health',
		});
		const json = JSON.stringify(route);
		expect(json).toContain('"dial":"10.47.1.2:8080"');
		expect(json).toContain('"dial":"10.47.1.3:8080"');
		// Caddy's JSON field names; the Caddyfile spellings (`lb_policy`, `health_uri`) are refused
		// as unknown fields and fail the whole config load.
		expect(json).toContain('"load_balancing":{"selection_policy":{"policy":"least_conn"},"try_duration":"3s","try_interval":"250ms"}');
		expect(json).toContain(
			'"health_checks":{"active":{"uri":"/health","interval":"5s","headers":{"Host":["blog.example.dev"]}},"passive":{"fail_duration":"30s"}}',
		);
		expect(json).not.toContain('lb_policy');
		expect(json).not.toContain('health_uri');
	});

	test('active health checks carry the route host, so a copy behind another node\'s Caddy is reachable', () => {
		const route = compileSiteRoute({
			...base,
			upstreams: ['127.0.0.1:19001', '10.47.1.3:80'],
			healthPath: '/health',
		});
		const json = JSON.stringify(route);
		// Without a Host, Caddy probes with the dial address; the remote node's Caddy routes by Host
		// and answers 404/no route, so every remote copy stayed unhealthy (F7).
		expect(json).toContain('"active":{"uri":"/health","interval":"5s","headers":{"Host":["blog.example.dev"]}}');
		// Proxied requests already keep the client's Host (Caddy's default): nothing rewrites it.
		expect(json).not.toContain('"Host":["{');
	});

	test('readiness path drives active checks and Caddy keeps in-flight requests for the drain', () => {
		const route = compileSiteRoute({
			...base,
			upstreams: ['10.47.1.2:8080', '10.47.1.3:8080'],
			healthPath: '/healthz',
			readinessPath: '/readyz',
			drainSeconds: 10,
		});
		const json = JSON.stringify(route);
		expect(json).toContain('"uri":"/readyz"');
		expect(json).not.toContain('"uri":"/healthz"');
		// Two passes rejoin, three failures eject; each probe times out in 2 s.
		expect(json).toContain('"timeout":"2s","passes":2,"fails":3');
		// A copy leaves the upstream list one desired-state version before it restarts.
		expect(json).toContain('"stream_close_delay":"10s"');
		expect(json).not.toContain('drain_timeout');
		expect(json).toContain('"transport":{"protocol":"http","dial_timeout":"5s","response_header_timeout":"5m","keep_alive":{"idle_timeout":"30s"}}');
	});

	test('a single copy with a readiness path is still checked, so it takes no traffic until ready', () => {
		const route = compileSiteRoute({ ...base, upstream: '10.47.1.2:8080', readinessPath: '/readyz' });
		const json = JSON.stringify(route);
		expect(json).toContain('"health_checks":{"active":{"uri":"/readyz"');
		expect(json).not.toContain('"load_balancing"');
	});

	test('without release-phase fields the route is exactly as before', () => {
		const route = compileSiteRoute({ ...base, upstreams: ['10.47.1.2:8080', '10.47.1.3:8080'], healthPath: '/health' });
		const json = JSON.stringify(route);
		expect(json).not.toContain('readiness');
		expect(json).not.toContain('drain_timeout');
		expect(json).not.toContain('stream_close_delay');
		expect(json).not.toContain('"transport"');
	});

	test('the active health-check interval follows replicas.healthIntervalSeconds', () => {
		const route = (healthIntervalSeconds?: number) =>
			JSON.stringify(
				compileSiteRoute({ ...base, upstreams: ['10.47.1.2:8080', '10.47.1.3:8080'], healthPath: '/health', healthIntervalSeconds }),
			);
		expect(route(15)).toContain('"active":{"uri":"/health","interval":"15s",');
		// Out of range (or absent, from an older control plane) is Caddy's documented 5 s.
		expect(route(0)).toContain('"interval":"5s"');
		expect(route(2.5)).toContain('"interval":"5s"');
	});

	test('protected sites forward_auth to the agent and set noindex/private', () => {
		const route = compileSiteRoute({ ...base, accessMode: 'platform' });
		const json = JSON.stringify(route);
		expect(json).toContain('reverse_proxy');
		expect(json).toContain('/_yoal/verify');
		expect(json).toContain('noindex');
		expect(json).toContain('private');
	});

	describe('health probes of a protected copy (F7 review)', () => {
		type Sub = { match?: unknown; terminal?: boolean; handle: Array<Record<string, unknown>> };
		const subroutes = (input: SiteCompileInput) =>
			(compileSiteRoute(input) as { handle: Array<{ routes: Sub[] }> }).handle[0]!.routes;
		const authOf = (input: SiteCompileInput) => subroutes(input).find((sub) => JSON.stringify(sub.handle).includes('/_yoal/verify'));
		const probeOf = (input: SiteCompileInput) => subroutes(input).find((sub) => JSON.stringify(sub.match ?? '').includes('client_ip'));
		const protectedCopy: SiteCompileInput = {
			...base,
			accessMode: 'platform',
			upstream: '127.0.0.1:19001',
			healthPath: '/healthz',
			healthProbeCidr: '10.47.0.0/16',
		};

		test('an overlay GET or HEAD of exactly the health path gets the app\'s status for that path and nothing else', () => {
			const routes = subroutes(protectedCopy);
			const probe = probeOf(protectedCopy)!;
			// It runs first and ends the chain, so the access check after it is never consulted for it.
			expect(routes[0]).toEqual(probe);
			expect(probe.terminal).toBe(true);
			expect(probe.match).toEqual([
				{
					method: ['GET', 'HEAD'],
					path: ['/healthz'],
					// Caddy's `path` is case-insensitive; the anchored regexp is not.
					path_regexp: { pattern: '^/healthz$' },
					// The resolved client address: the peer unless a trusted proxy supplied it.
					client_ip: { ranges: ['10.47.0.0/16'] },
				},
			]);
			// Matchers see a cleaned path, the proxy forwards the raw one (`/admin/../healthz`,
			// `//healthz`, `/healthz?x=1`): the upstream request is rewritten to exactly the health
			// path, with the query emptied.
			const [rewrite, proxy] = probe.handle;
			expect(rewrite).toEqual({ handler: 'rewrite', uri: '/healthz?' });
			expect(proxy!.handler).toBe('reverse_proxy');
			expect(proxy!.upstreams).toEqual([{ dial: '127.0.0.1:19001' }]);
			// Only the upstream's status comes back: no body, no upstream header.
			expect(proxy!.handle_response).toEqual([
				{ routes: [{ handle: [{ handler: 'static_response', status_code: '{http.reverse_proxy.status_code}' }] }] },
			]);
			expect(probe.handle).toHaveLength(2);
			expect(JSON.stringify(probe)).not.toMatch(/copy_response|X-Forwarded-For/);
			// The access check itself has no exceptions any more.
			expect(authOf(protectedCopy)!.match).toBeUndefined();
		});

		test('every copy upstream is a target, as for real traffic', () => {
			const probe = probeOf({ ...protectedCopy, upstreams: ['127.0.0.1:19001', '10.47.1.3:8080'] })!;
			expect(probe.handle[1]!.upstreams).toEqual([{ dial: '127.0.0.1:19001' }, { dial: '10.47.1.3:8080' }]);
		});

		test('without a known overlay, a health path, an upstream or protection, nothing is exempt', () => {
			for (const input of [
				{ ...protectedCopy, healthProbeCidr: undefined },
				{ ...protectedCopy, healthProbeCidr: null },
				{ ...protectedCopy, healthPath: undefined },
				{ ...protectedCopy, upstream: null },
				{ ...protectedCopy, accessMode: 'public' as const },
			])
				expect(probeOf(input)).toBeUndefined();
			expect(authOf({ ...protectedCopy, healthProbeCidr: null })!.match).toBeUndefined();
		});

		test('a health path that is a pattern, an escape or a placeholder is never exempt', () => {
			for (const healthPath of ['/*', '/health*', '/a%2Fb', '/{http.request.uri}', '/a b', 'healthz', '/a?b'])
				expect(probeOf({ ...protectedCopy, healthPath })).toBeUndefined();
			// A malformed CIDR would fail the node's whole Caddy load: no exemption instead.
			expect(probeOf({ ...protectedCopy, healthProbeCidr: '0.0.0.0/0 ' })).toBeUndefined();
			expect(probeOf({ ...protectedCopy, healthProbeCidr: 'any' })).toBeUndefined();
		});

		test('regexp metacharacters in the path are escaped', () => {
			const probe = probeOf({ ...protectedCopy, healthPath: '/v1.0/health-check_x~' })!;
			expect(JSON.stringify(probe.match)).toContain('"pattern":"^/v1\\\\.0/health-check_x~$"');
			expect(probe.handle[0]).toEqual({ handler: 'rewrite', uri: '/v1.0/health-check_x~?' });
		});
	});

	test('redirects compile to redir handlers and rewrites to rewrite handlers', () => {
		const route = compileSiteRoute({
			...base,
			redirects: [
				{ from: '/old', to: '/new', status: 301 },
				{ from: '/legacy/*', to: '/posts/:splat', status: 302 },
				{ from: '/api', to: '/api.html', status: 200 },
			],
		});
		const json = JSON.stringify(route);
		expect(json).toContain('"handler":"static_response"');
		expect(json).toContain('"Location":["/posts/{http.regexp.splat}"]');
		expect(json).toContain('"handler":"rewrite"');
	});

	test('SPA and cleanUrls add rewrite routes before the file server', () => {
		const route = compileSiteRoute({ ...base, site: { ...base.site, spa: true, cleanUrls: true } });
		const json = JSON.stringify(route);
		expect(json).toContain('/index.html');
		expect(json).toContain('try_files');
	});

	test('trailing-slash redirects keep the query string', () => {
		const always = JSON.stringify(compileSiteRoute({ ...base, site: { ...base.site, trailingSlash: 'always' } }));
		expect(always).toContain('{http.request.uri.path}/{http.request.uri.prefixed_query}');
		expect(always).not.toContain('{http.request.uri}/');
		const never = JSON.stringify(compileSiteRoute({ ...base, site: { ...base.site, trailingSlash: 'never' } }));
		expect(never).toContain('{http.regexp.yoal_slash.path}{http.request.uri.prefixed_query}');
	});

	test('protected sites never emit public cache headers, even from _headers', () => {
		const json = JSON.stringify(
			compileSiteRoute({
				...base,
				accessMode: 'password',
				headers: [{ path: '/assets/*', headers: { 'Cache-Control': 'public, max-age=600, s-maxage=600' } }],
			}),
		);
		expect(json).not.toContain('public,');
		expect(json).toContain('private, max-age=31536000, immutable');
		expect(json).toContain('private, no-cache');
		expect(json).toContain('"Cache-Control":["private, max-age=600"]');
		// Public sites keep shared caching for hashed assets.
		expect(JSON.stringify(compileSiteRoute(base))).toContain('public, max-age=31536000, immutable');
	});

	test('only hashed files under /assets are cached immutably', () => {
		const route = compileSiteRoute(base);
		const json = JSON.stringify(route);
		expect(json).not.toContain('"/assets/*"');
		const patterns = [...json.matchAll(/"pattern":"((?:[^"\\]|\\.)*)"/g)].map((match) =>
			new RegExp(JSON.parse(`"${match[1]}"`)),
		);
		const immutable = (path: string) => patterns.some((pattern) => pattern.test(path));
		expect(immutable('/assets/index-DiwrgTda.js')).toBe(true);
		expect(immutable('/_astro/hoisted.B9xKz_1q.css')).toBe(true);
		expect(immutable('/static/main.3f9a2b7c.js')).toBe(true);
		expect(immutable('/assets/logo.png')).toBe(false);
		expect(immutable('/assets/hero-image.jpg')).toBe(false);
	});
});

describe('compileCaddyConfig', () => {
	test('emits a catch-all 404, per-site routes and error routes', () => {
		const config = compileCaddyConfig({ listen: [':443'], sites: [base] });
		const json = JSON.stringify(config);
		expect(json).toContain('"@id":"site:prj_1:blog.example.dev:blog.example.dev"');
		expect(json).toContain('"@id":"catch-all"');
		expect(json).toContain('"@id":"error:blog.example.dev"');
		expect(json).toContain('"automatic_https":{"disable":true}');
	});

	test('TLS mode installs a wildcard DNS-01 policy and :80 redirect', () => {
		const config = compileCaddyConfig({
			listen: [':443'],
			sites: [base],
			tls: {
				email: 'ops@example.dev',
				cloudflareApiToken: 'cf-token',
				subjects: ['*.example.dev', 'example.dev'],
			},
		});
		const json = JSON.stringify(config);
		expect(json).toContain('"module":"acme"');
		expect(json).toContain('"name":"cloudflare"');
		expect(json).toContain('"subjects":["*.example.dev","example.dev"]');
		expect(json).toContain('"http_redirect"');
		expect(json).not.toContain('"automatic_https"');
	});

	test('preserves a platform route ahead of content routes', () => {
		const config = compileCaddyConfig({
			listen: [':443'],
			sites: [base],
			platform: { host: 'control.example.dev', upstream: 'unix//run/yoal/control.sock' },
		});
		const json = JSON.stringify(config);
		expect(json).toContain('"@id":"platform"');
		expect(json).toContain('"host":["control.example.dev"]');
		expect(json).toContain('"dial":"unix//run/yoal/control.sock"');
	});

	test('W9: a control upstream list uses the first selection policy and a /readyz health check', () => {
		const config = compileCaddyConfig({
			listen: [':443'],
			sites: [base],
			platform: {
				host: 'control.example.dev',
				upstream: 'unix//run/yoal/control.sock',
				upstreams: [
					{ dial: 'http://192.0.2.20:8080', priority: 1 },
					{ dial: 'unix//run/yoal/control.sock', priority: 0 },
				],
				healthUri: '/readyz',
			},
		});
		const platform = ((config as any).apps.http.servers.content.routes as any[]).find((route) => route['@id'] === 'platform');
		const proxy = platform.handle.find((handler: any) => handler.handler === 'reverse_proxy');
		// Caddy's JSON field names: the Caddyfile's `lb_policy` is an unknown field and fails the
		// whole config load on every ingress (prod, 2026-11-29).
		expect(proxy.load_balancing).toEqual({ selection_policy: { policy: 'first' } });
		expect(JSON.stringify(config)).not.toContain('lb_policy');
		// The list is sorted by priority: this node's socket first, the peer second.
		expect(proxy.upstreams).toEqual([
			{ dial: 'unix//run/yoal/control.sock' },
			{ dial: '192.0.2.20:8080' },
		]);
		expect(proxy.health_checks.active).toMatchObject({ uri: '/readyz', interval: '5s', headers: { Host: ['control.example.dev'] } });
	});
});
