import { describe, expect, test } from 'bun:test';
import { INGRESS_HEALTH_PATH } from '@yoal/contracts';
import {
	compileCaddyConfig,
	compileIngressProtection,
	type IngressProtectionOptions,
} from './compile.ts';

type Json = Record<string, any>;

const baseOptions: IngressProtectionOptions = {
	proxyProtocol: 'off',
	trustedProxies: [],
	healthPort: 8099,
	healthDir: '/run/yoal/health',
	tls: true,
	drainSeconds: 20,
};

function config(extra: Partial<IngressProtectionOptions> = {}): Json {
	const compiled = compileCaddyConfig({
		listen: [':443'],
		sites: [],
		tls: { email: 'ops@example.com', subjects: ['*.example.com', 'example.com'] },
		contentDomain: 'example.com',
	});
	return compileIngressProtection(compiled, { ...baseOptions, ...extra }) as Json;
}

const serversOf = (value: Json): Json => value.apps.http.servers;

describe('ingress protection (HA-PLAN H19)', () => {
	test('the health route answers any Host before every host route, on 443, 80 and the health port', () => {
		const value = config();
		const servers = serversOf(value);
		for (const name of ['content', 'http_redirect', 'ingress_health']) {
			const route = (servers[name].routes as Json[])[0]!;
			expect(route['@id']).toBe(`yoal-health:${name}`);
			expect(route.match).toEqual([{ path: [INGRESS_HEALTH_PATH] }]);
			expect(route.match[0].host).toBeUndefined();
		}
		expect(servers.ingress_health.listen).toEqual([':8099']);
		expect(servers.ingress_health.automatic_https).toEqual({ disable: true });
		// The lame-duck Close header is second, non-terminal, so it applies to every answer.
		const drain = (servers.content.routes as Json[])[1]!;
		expect(drain.match).toEqual([{ file: { root: '/', try_files: ['/run/yoal/health/draining'] } }]);
		expect(drain.handle).toEqual([{ handler: 'headers', response: { set: { Connection: ['close'] } } }]);
		expect(drain.terminal).toBeUndefined();
	});

	test('refuses a non-CIDR trusted proxy and the public ports, before Caddy ever loads it', () => {
		expect(() => config({ proxyProtocol: 'v2', trustedProxies: ['10.0.0.5'] })).toThrow(/CIDR/);
		expect(() => config({ trustedProxies: ['not-an-address'] })).toThrow(/CIDR/);
		expect(() => config({ healthPort: 80 })).toThrow(/80\/443/);
		expect(() => config({ healthPort: 0 })).toThrow(/port/);
	});
});
