import { describe, expect, test } from 'bun:test';
import { compileCaddyConfig, compileSiteRoute, parseSiteConfig } from './index.ts';
import type { SiteCompileInput } from './compile.ts';

const file = (text: string) => new TextEncoder().encode(text);

describe('parseSiteConfig', () => {
	test('rejects traversal and dangling splats', () => {
		expect(() => parseSiteConfig({ _redirects: file('../etc /x 301\n') })).toThrow();
		expect(() => parseSiteConfig({ _redirects: file('/a/*/b /x 301\n') })).toThrow(/only allowed at the end/);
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
		const probeOf = (input: SiteCompileInput) => subroutes(input).find((sub) => JSON.stringify(sub.match ?? '').includes('client_ip'));
		const protectedCopy: SiteCompileInput = {
			...base,
			accessMode: 'platform',
			upstream: '127.0.0.1:19001',
			healthPath: '/healthz',
			healthProbeCidr: '10.47.0.0/16',
		};

		test('a health path that is a pattern, an escape or a placeholder is never exempt', () => {
			for (const healthPath of ['/*', '/health*', '/a%2Fb', '/{http.request.uri}', '/a b', 'healthz', '/a?b'])
				expect(probeOf({ ...protectedCopy, healthPath })).toBeUndefined();
			// A malformed CIDR would fail the node's whole Caddy load: no exemption instead.
			expect(probeOf({ ...protectedCopy, healthProbeCidr: '0.0.0.0/0 ' })).toBeUndefined();
			expect(probeOf({ ...protectedCopy, healthProbeCidr: 'any' })).toBeUndefined();
		});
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
});
