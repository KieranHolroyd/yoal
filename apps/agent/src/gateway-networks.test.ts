import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTAINER_GATEWAY_ADDRESS, desiredStateSchema, type DesiredState } from '@yoal/contracts';
import { ServiceForwarder, isGatewayAddress } from './endpoints.ts';
import { GatewayNetworks, addHostsFingerprint, assertGatewayHosts, fillGatewayAddresses, type GatewayNetwork } from './gateway-networks.ts';
import { workloadFingerprint } from './runtime.ts';

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const ORG = 'yoal-org-org_1';

function state(overrides: { workload?: Record<string, unknown>; endpoint?: Record<string, unknown> } = {}): DesiredState {
	return desiredStateSchema.parse({
		version: 1,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: '2026-12-27T00:00:00Z',
		contentDomain: 'sites.test',
		platformOrigin: 'https://control.test',
		releases: [],
		routes: [],
		gatewayNetworks: [ORG],
		workloads: [
			{
				id: 'wld_1', projectId: 'prj_1', projectSlug: 'web', deploymentId: 'dep_1', orgId: 'org_1', networkName: ORG,
				runtime: 'container', status: 'running', release: null, image: 'ghcr.io/acme/web:1', upstream: '127.0.0.1:3000',
				memoryMb: 256, cpus: 1, port: 3000, healthPath: '/', socketActivation: false, activationVersion: 'a'.repeat(64), env: {}, secrets: [],
				dataSizeMb: null, gatewayHosts: ['db-1'], ...overrides.workload,
			},
		],
		serviceEndpoints: [
			{ id: 'sve_1', kind: 'database', serviceId: 'db_1', localPort: 21_004, upstream: { nodeId: 'nod_1', address: '127.0.0.1', port: 15_432 }, role: 'primary', gatewayNetwork: ORG, version: 1, ...overrides.endpoint },
		],
		readEndpoints: [
			{ id: 'sve_2', kind: 'database', serviceId: 'db_1', role: 'read', localPort: 23_001, upstreams: [{ nodeId: 'nod_1', address: '127.0.0.1', port: 15_432 }], gatewayNetwork: ORG },
		],
	});
}

describe('filling in container gateways (D522)', () => {
	test('endpoints and hosts get the address of the container’s own network', () => {
		const filled = fillGatewayAddresses(state(), new Map([[ORG, '10.89.7.1'], ['yoal-org-other', '10.89.8.1']]));
		expect(filled.serviceEndpoints[0]).toMatchObject({ gatewayAddress: '10.89.7.1' });
		expect(filled.readEndpoints?.[0]).toMatchObject({ gatewayAddress: '10.89.7.1' });
		expect(filled.workloads[0]?.addHosts).toEqual([{ host: 'db-1', address: '10.89.7.1' }]);
		// The helper's request schema has no `gatewayHosts`.
		expect(filled.workloads[0]).not.toHaveProperty('gatewayHosts');
		expect(() => assertGatewayHosts(filled.workloads[0]!)).not.toThrow();
	});

	test('a network with no address gives no address, and its container is refused rather than started', () => {
		const filled = fillGatewayAddresses(state(), new Map());
		expect(filled.serviceEndpoints[0]).not.toHaveProperty('gatewayAddress');
		expect(filled.workloads[0]).not.toHaveProperty('addHosts');
		expect(() => assertGatewayHosts(filled.workloads[0]!)).toThrow(/not available on container network yoal-org-org_1/);
	});

	test('the fixed address of the shared network is the fallback when it is sent', () => {
		const legacy = [{ host: 'db-1', address: CONTAINER_GATEWAY_ADDRESS }];
		const shared = state({ workload: { addHosts: legacy }, endpoint: { gatewayAddress: CONTAINER_GATEWAY_ADDRESS } });
		const filled = fillGatewayAddresses(shared, new Map());
		expect(filled.serviceEndpoints[0]).toMatchObject({ gatewayAddress: CONTAINER_GATEWAY_ADDRESS });
		expect(filled.workloads[0]?.addHosts).toEqual(legacy);
		expect(() => assertGatewayHosts(filled.workloads[0]!)).not.toThrow();
	});

	test('a moved gateway re-renders the container; the fixed address does not', () => {
		const at = (address: string) => workloadFingerprint(fillGatewayAddresses(state(), new Map([[ORG, address]])).workloads[0]!);
		expect(at('10.89.7.1')).not.toBe(at('10.89.9.1'));
		const { gatewayHosts: _hosts, ...plain } = state().workloads[0]!;
		expect(at(CONTAINER_GATEWAY_ADDRESS)).toBe(workloadFingerprint(plain));
		expect(addHostsFingerprint(plain)).toEqual({});
	});
});

describe('GatewayNetworks', () => {
	const answers = (...list: Array<GatewayNetwork[] | null | Error>) => {
		const calls: string[][] = [];
		return {
			calls,
			resolve: async (names: string[]) => {
				calls.push(names);
				const next = list.length > 1 ? list.shift()! : list[0]!;
				if (next instanceof Error) throw next;
				return next;
			},
		};
	};

	test('reports only what the helper can serve, and nothing before it has answered', async () => {
		const { resolve } = answers(new Error('socket closed'), [{ name: ORG, gateway: '10.89.7.1' }]);
		const networks = new GatewayNetworks({ resolve });
		expect(networks.report()).toBeUndefined();
		expect(await networks.refresh([ORG, 'yoal-org-b'], true)).toBe(false);
		expect(networks.report()).toBeUndefined();
		expect(await networks.refresh([ORG, 'yoal-org-b'], true)).toBe(true);
		expect(networks.report()).toEqual([ORG]);
		expect(networks.addresses()).toEqual(['10.89.7.1']);
	});

	test('never uses an address without the endpoint guard, and never one that is not private', async () => {
		const { resolve, calls } = answers([{ name: ORG, gateway: '203.0.113.7' }]);
		const networks = new GatewayNetworks({ resolve });
		await networks.refresh([ORG], false);
		expect(calls).toEqual([]);
		expect(networks.report()).toBeUndefined();
		await networks.refresh([ORG], true);
		expect(networks.report()).toEqual([]);
		expect(networks.addresses()).toEqual([]);
	});

	test('keeps the last answer through a helper outage and an agent restart', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-gwnet-'));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const statePath = join(dir, 'gateway-networks.json');
		const first = new GatewayNetworks({ statePath, resolve: answers([{ name: ORG, gateway: '10.89.7.1' }]).resolve });
		await first.refresh([ORG], true);

		let now = 1_000_000;
		const second = new GatewayNetworks({ statePath, now: () => now, resolve: answers(new Error('down'), null).resolve });
		await second.refresh([ORG], true);
		expect(second.addresses()).toEqual(['10.89.7.1']);
		expect(second.report()).toBeUndefined();
		expect(second.retryDue()).toBe(false);
		now += 15_000;
		expect(second.retryDue()).toBe(true);
		// An older helper is an answer: it serves none.
		await second.refresh([ORG], true);
		expect(second.report()).toEqual([]);
	});

	test('an unchanged, complete answer is not asked for on every converge', async () => {
		let now = 0;
		const { resolve, calls } = answers([{ name: ORG, gateway: '10.89.7.1' }]);
		const networks = new GatewayNetworks({ resolve, now: () => now });
		await networks.refresh([ORG], true);
		await networks.refresh([ORG], true);
		expect(calls).toHaveLength(1);
		now += 5 * 60_000;
		await networks.refresh([ORG], true);
		expect(calls).toHaveLength(2);
		expect(networks.retryDue(now + 60 * 60_000)).toBe(false);
	});
});

describe('the forwarder binds verified gateways only', () => {
	test('an address the helper did not verify is refused', () => {
		expect(isGatewayAddress('10.89.7.1', [CONTAINER_GATEWAY_ADDRESS, '10.89.7.1'])).toBe(true);
		for (const address of ['10.89.8.1', '10.47.1.2', '192.168.1.10', '0.0.0.0', '127.0.0.1', '010.89.7.1'])
			expect(isGatewayAddress(address, [CONTAINER_GATEWAY_ADDRESS, '10.89.7.1'])).toBe(false);

		const logs: string[] = [];
		const forwarder = new ServiceForwarder({ log: (_level, message) => logs.push(message) });
		cleanup.push(() => forwarder.close());
		const filled = fillGatewayAddresses(state(), new Map([[ORG, '10.47.1.2']]));
		forwarder.converge(filled.serviceEndpoints, [], { gatewayAllowed: true, gateways: ['10.89.7.1'] });
		expect(forwarder.listening()).toEqual({ 21004: ['127.0.0.1'] });
		expect(logs.join('\n')).toContain('refusing to bind 10.47.1.2');
	});
});
