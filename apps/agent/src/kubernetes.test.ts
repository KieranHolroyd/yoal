import { describe, expect, test } from 'bun:test';
import { compileKubernetesRoute } from './caddy-config.ts';

describe('kubernetes routes', () => {
	test('API routes refuse missing bearer tokens and enforce the allowlist before proxying', () => {
		const route = compileKubernetesRoute({
			clusterId: 'kc_1',
			kind: 'api',
			host: 'lab-org1.k8s.sites.test',
			upstream: '127.0.0.1:22000',
			upstreams: [],
			upstreamTls: true,
			bearerOnly: true,
			allowCidrs: ['203.0.113.0/24'],
		});
		const json = JSON.stringify(route);
		expect(route.match).toEqual([{ host: ['lab-org1.k8s.sites.test'] }]);
		const subroutes = (route.handle as Array<{ routes: Array<Record<string, unknown>> }>)[0]!.routes;
		expect(subroutes).toHaveLength(3);
		expect(JSON.stringify(subroutes[0])).toContain('"client_ip":{"ranges":["203.0.113.0/24"]}');
		expect(JSON.stringify(subroutes[1])).toContain('"Authorization":["Bearer *"]');
		expect(JSON.stringify(subroutes[1])).toContain('/livez');
		expect(json).toContain('"insecure_skip_verify":true');
		expect(json).toContain('"flush_interval":-1');
	});
});
